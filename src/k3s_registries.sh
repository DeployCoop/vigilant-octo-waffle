#!/usr/bin/env bash
# ==============================================================================
# src/k3s_registries.sh - Container Registry Mirrors & Auth Provisioning for K3s
# ==============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

# Test seams with safe defaults.
REGISTRIES_DIR="${VOW_REGISTRIES_DIR:-/etc/rancher/k3s}"
K3S_YAML="${VOW_K3S_YAML:-/etc/rancher/k3s/k3s.yaml}"

SOURCE_REGISTRIES=""
SSH_TARGET=""
SSH_PORT="22"
SSH_KEY=""
TARGETS_FILE=""
COPY_KUBECONFIG=false

usage() {
  cat << 'EOF'
Usage: ./src/k3s_registries.sh [options]

Installs registries.yaml mirror & credential configuration into /etc/rancher/k3s/
locally or across remote nodes, and optionally distributes kubeconfig.

Options:
  --file <path>                Path to custom registries.yaml source file
  --remote <user@host>         Deploy registries.yaml to remote host via SSH/SCP
  --targets <file>             Deploy to multiple hosts listed in targets file
  --ssh-port <port>            SSH port for remote connections (default: 22)
  --ssh-key <path>             Path to SSH private key
  --copy-kubeconfig            Also copy /etc/rancher/k3s/k3s.yaml to ~/.kube/config
  -h, --help                   Show this help message

Examples:
  # Configure locally:
  ./src/k3s_registries.sh

  # Configure on remote node:
  ./src/k3s_registries.sh --remote root@192.168.1.50

  # Deploy across all targets and sync kubeconfig:
  ./src/k3s_registries.sh --targets targets.txt --copy-kubeconfig
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --file)
      SOURCE_REGISTRIES="$2"
      shift 2
      ;;
    --remote)
      SSH_TARGET="$2"
      shift 2
      ;;
    --targets)
      TARGETS_FILE="$2"
      shift 2
      ;;
    --ssh-port)
      SSH_PORT="$2"
      shift 2
      ;;
    --ssh-key)
      SSH_KEY="$2"
      shift 2
      ;;
    --copy-kubeconfig)
      COPY_KUBECONFIG=true
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage
      exit 1
      ;;
  esac
done

# YAML single-quoted scalar: embedded single quotes double; newlines
# are rejected by the caller (they cannot be represented safely here).
yaml_single_quote() {
  local v="$1"
  v=${v//\'/\'\'}
  printf "'%s'" "${v}"
}

# Resolve registries.yaml content
resolve_registries_file() {
  if [[ -n "${SOURCE_REGISTRIES}" && -f "${SOURCE_REGISTRIES}" ]]; then
    echo "${SOURCE_REGISTRIES}"
    return 0
  fi

  local gen="${PROJECT_ROOT}/.secrets/registries.yaml"
  mkdir -p "${PROJECT_ROOT}/.secrets"
  chmod 700 "${PROJECT_ROOT}/.secrets"

  # Only reuse existing if it does not contain empty or unexpanded auth credentials
  if [[ -f "${gen}" ]] && ! grep -q '\${' "${gen}" && ! grep -qE '(username|password):[[:space:]]*(""|\x27\x27|[[:space:]]*$)' "${gen}"; then
    echo "${gen}"
    return 0
  fi

  if [[ -f "${PROJECT_ROOT}/src/registries.yaml" ]]; then
    echo "${PROJECT_ROOT}/src/registries.yaml"
    return 0
  fi

  # Generate clean registries.yaml (0600: it may carry credentials)
  (umask 077; cat << 'EOF_REG' > "${gen}"
mirrors:
  docker.io:
    endpoint:
      - "https://registry-1.docker.io"
EOF_REG
  )

  # Only append auth config if non-empty, non-variable credentials are provided
  if [[ -n "${DOCKER_USERNAME:-}" && -n "${DOCKER_PASSWORD:-}" && "${DOCKER_USERNAME}" != \${* && "${DOCKER_PASSWORD}" != \${* ]]; then
    if [[ "${DOCKER_USERNAME}" == *$'\n'* || "${DOCKER_PASSWORD}" == *$'\n'* ]]; then
      echo "Error: registry credentials must not contain newlines." >&2
      return 1
    fi
    {
      echo "configs:"
      echo '  "docker.io":'
      echo "    auth:"
      printf '      username: %s\n' "$(yaml_single_quote "${DOCKER_USERNAME}")"
      printf '      password: %s\n' "$(yaml_single_quote "${DOCKER_PASSWORD}")"
    } >> "${gen}"
  fi
  chmod 600 "${gen}"

  echo "${gen}"
}

REG_FILE=$(resolve_registries_file)

deploy_local() {
  echo "==> Configuring ${REGISTRIES_DIR}/registries.yaml locally..."

  if [[ $(id -u) -eq 0 ]]; then
    mkdir -p "${REGISTRIES_DIR}"
    cp -v "${REG_FILE}" "${REGISTRIES_DIR}/registries.yaml"
    chmod 600 "${REGISTRIES_DIR}/registries.yaml"
  else
    sudo mkdir -p "${REGISTRIES_DIR}"
    sudo cp -v "${REG_FILE}" "${REGISTRIES_DIR}/registries.yaml"
    sudo chmod 600 "${REGISTRIES_DIR}/registries.yaml"
  fi

  if [[ "${COPY_KUBECONFIG}" == "true" ]]; then
    if [[ -f "${K3S_YAML}" ]]; then
      mkdir -p ~/.kube
      if [[ $(id -u) -eq 0 ]]; then
        cp -v "${K3S_YAML}" ~/.kube/config
      else
        sudo cp "${K3S_YAML}" ~/.kube/config
        sudo chown "$(id -u):$(id -g)" ~/.kube/config
      fi
      chmod 600 ~/.kube/config
      echo "  [OK] Copied k3s.yaml to ~/.kube/config"
    else
      echo "Error: --copy-kubeconfig requested but ${K3S_YAML} does not exist." >&2
      return 1
    fi
  fi

  echo "==> Local registries.yaml setup complete."
}

deploy_remote() {
  local host="$1"
  echo "============================================================"
  echo "Deploying registries.yaml to remote host: ${host}"
  echo "============================================================"

  local ssh_opts=(-p "${SSH_PORT}" -o "StrictHostKeyChecking=accept-new" -o "ConnectTimeout=10")
  # BatchMode only without a terminal: #81 added it unconditionally,
  # which broke password and passphrase-key auth for interactive CLI use.
  [[ -t 0 ]] || ssh_opts+=(-o "BatchMode=yes")
  if [[ -n "${SSH_KEY}" ]]; then
    ssh_opts+=(-i "${SSH_KEY}")
  fi
  local scp_opts=(-P "${SSH_PORT}" -o "StrictHostKeyChecking=accept-new" -o "ConnectTimeout=10")
  [[ -t 0 ]] || scp_opts+=(-o "BatchMode=yes")
  if [[ -n "${SSH_KEY}" ]]; then
    scp_opts+=(-i "${SSH_KEY}")
  fi

  ssh "${ssh_opts[@]}" "${host}" "sudo mkdir -p ${REGISTRIES_DIR}"
  # Stage via a remote mktemp file (0600 by construction), never the
  # predictable /tmp/registries.yaml a local user could pre-plant.
  local remote_tmp
  remote_tmp=$(ssh "${ssh_opts[@]}" "${host}" "mktemp /tmp/registries.yaml.XXXXXX")
  if [[ ! "${remote_tmp}" =~ ^/tmp/registries\.yaml\.[A-Za-z0-9]+$ ]]; then
    echo "Error: unexpected remote staging path from ${host}: ${remote_tmp}" >&2
    return 1
  fi
  scp "${scp_opts[@]}" "${REG_FILE}" "${host}:${remote_tmp}"
  ssh "${ssh_opts[@]}" "${host}" "sudo mv ${remote_tmp} ${REGISTRIES_DIR}/registries.yaml && sudo chmod 600 ${REGISTRIES_DIR}/registries.yaml"
  echo "  [OK] Deployed ${REGISTRIES_DIR}/registries.yaml to ${host}"

  if [[ "${COPY_KUBECONFIG}" == "true" ]]; then
    if [[ ! -f "${K3S_YAML}" ]]; then
      echo "Error: --copy-kubeconfig requested but ${K3S_YAML} does not exist." >&2
      return 1
    fi
    local remote_kube_tmp
    remote_kube_tmp=$(ssh "${ssh_opts[@]}" "${host}" "mktemp /tmp/k3s.yaml.XXXXXX")
    if [[ ! "${remote_kube_tmp}" =~ ^/tmp/k3s\.yaml\.[A-Za-z0-9]+$ ]]; then
      echo "Error: unexpected remote staging path from ${host}: ${remote_kube_tmp}" >&2
      return 1
    fi
    scp "${scp_opts[@]}" "${K3S_YAML}" "${host}:${remote_kube_tmp}"
    ssh "${ssh_opts[@]}" "${host}" "mkdir -p ~/.kube && sudo mv ${remote_kube_tmp} ~/.kube/config && sudo chown \$(id -u):\$(id -g) ~/.kube/config && chmod 600 ~/.kube/config"
    echo "  [OK] Copied k3s.yaml to ~/.kube/config on ${host}"
  fi
}

if [[ -n "${TARGETS_FILE}" ]]; then
  if [[ ! -f "${TARGETS_FILE}" ]]; then
    echo "Error: Targets file '${TARGETS_FILE}' not found." >&2
    exit 1
  fi

  # D12: --targets deploys to the listed hosts only. It must not
  # reconfigure the local node (or overwrite ~/.kube/config via
  # --copy-kubeconfig) as a side effect; run with no --targets /
  # --remote for a local deploy.
  failures=0
  while IFS= read -r line || [[ -n "$line" ]]; do
    target=$(echo "${line}" | tr -d '\r' | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')
    [[ -z "${target}" || "${target}" =~ ^# ]] && continue
    if ! deploy_remote "${target}"; then
      echo "Error: deploy to ${target} failed." >&2
      failures=$((failures + 1))
    fi
  done < "${TARGETS_FILE}"
  if [[ ${failures} -gt 0 ]]; then
    echo "Error: registries deploy failed on ${failures} host(s)." >&2
    exit 1
  fi
elif [[ -n "${SSH_TARGET}" ]]; then
  deploy_remote "${SSH_TARGET}"
else
  deploy_local
fi
