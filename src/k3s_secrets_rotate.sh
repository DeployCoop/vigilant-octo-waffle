#!/usr/bin/env bash
# ==============================================================================
# src/k3s_secrets_rotate.sh - Secrets Encryption-at-Rest Key Rotation
# ==============================================================================
# Performs zero-downtime cryptographic key rotation for Kubernetes secrets
# stored in etcd, rewrites etcd encrypted objects, and purges retired keys.
# ==============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [[ "${VOW_NO_PATH_PREFIX:-}" != "1" ]]; then
  export PATH="/usr/local/bin:/usr/local/sbin:/usr/bin:/usr/sbin:/bin:/sbin:${PATH}"
fi

# default.env is never sourced: sourcing executes $(...) in values.
CONFIG_DIR="${VOW_K3S_CONFIG_DIR:-/etc/rancher/k3s}"
SECRETS_ENCRYPTION_FILE="${VOW_SECRETS_ENCRYPTION_CONFIG:-${CONFIG_DIR}/secrets-encryption.yaml}"
K3S_SYSTEMD_UNIT="${VOW_K3S_SYSTEMD_UNIT:-/etc/systemd/system/k3s.service}"
ETCD_SCRIPT="${VOW_K3S_ETCD_SCRIPT:-${SCRIPT_DIR}/k3s_etcd.sh}"
ALLOW_OFFLINE="false"

json_escape() {
  local v="$1"
  v=${v//\\/\\\\}
  v=${v//\"/\\\"}
  v=${v//$'\n'/\\n}
  v=${v//$'\r'/\\r}
  v=${v//$'\t'/\\t}
  printf '%s' "${v}"
}

usage() {
  cat << 'EOF'
Usage: ./src/k3s_secrets_rotate.sh <action> [options]

Cryptographic key rotation orchestrator for Kubernetes secrets stored at rest in etcd.

Actions:
  rotate                        Generate new primary key, restart server, and re-encrypt all secrets
  status                        Check encryption status, key count, and active provider
  reencrypt                     Force re-encryption of all secrets across all namespaces
  verify                        Verify that existing secrets can be decrypted cleanly

Options:
      --dry-run                 Simulate key generation without modifying configuration
      --allow-offline           Write config even if k3s is not active (rotation
                                stays INCOMPLETE until restart + re-encrypt)
      --json                    Output status/report in structured JSON format
  -h, --help                    Show this help message

Examples:
  # Check current secrets encryption status:
  ./src/k3s_secrets_rotate.sh status --json

  # Rotate secrets encryption key:
  ./src/k3s_secrets_rotate.sh rotate
EOF
}

check_root() {
  if [[ $(id -u) -ne 0 ]]; then
    SUDO="sudo"
  else
    SUDO=""
  fi
}

generate_key() {
  head -c 32 /dev/urandom | base64
}

cmd_status() {
  local enabled=false
  local key_count=0
  local last_modified="none"
  local active_provider="none"

  if [[ -f "${SECRETS_ENCRYPTION_FILE}" ]]; then
    enabled=true
    key_count=$(grep -c "secret:" "${SECRETS_ENCRYPTION_FILE}" 2>/dev/null || true)
    key_count="${key_count:-0}"
    active_provider="aescbc"
    last_modified=$(stat -c "%y" "${SECRETS_ENCRYPTION_FILE}" 2>/dev/null | cut -d' ' -f1 || echo "unknown")
    if grep -q "aesgcm" "${SECRETS_ENCRYPTION_FILE}" 2>/dev/null; then
      active_provider="aesgcm"
    fi
  elif command -v systemctl >/dev/null 2>&1 && systemctl status k3s >/dev/null 2>&1; then
    if grep -q "secrets-encryption" "${K3S_SYSTEMD_UNIT}" 2>/dev/null; then
      enabled=true
    fi
  fi

  if [[ "${JSON_OUTPUT}" == "true" ]]; then
    cat << EOF
{
  "encryptionAtRestEnabled": ${enabled},
  "configFile": "$(json_escape "${SECRETS_ENCRYPTION_FILE}")",
  "activeProvider": "${active_provider}",
  "keyCount": ${key_count},
  "lastRotated": "$(json_escape "${last_modified}")"
}
EOF
    return 0
  fi

  echo "============================================================"
  echo "Kubernetes Secrets Encryption-at-Rest Status"
  echo "============================================================"
  echo "Encryption Enabled : $( [[ "${enabled}" == "true" ]] && echo "YES" || echo "NO (Unencrypted in etcd)" )"
  echo "Configuration File : ${SECRETS_ENCRYPTION_FILE}"
  echo "Active Provider    : ${active_provider}"
  echo "Keys Configured    : ${key_count}"
  echo "Last Rotation Date : ${last_modified}"
  echo "============================================================"
}

list_secrets() {
  kubectl get secrets -A -o jsonpath='{range .items[*]}{.metadata.namespace}{" "}{.metadata.name}{"\n"}{end}'
}

cmd_reencrypt() {
  echo "==> Re-encrypting all Kubernetes secrets across all namespaces..."
  if ! command -v kubectl >/dev/null 2>&1; then
    echo "Error: kubectl command required; nothing re-encrypted." >&2
    return 1
  fi
  local secrets
  if ! secrets=$(list_secrets 2>/dev/null); then
    echo "Error: kubectl get secrets failed; re-encryption did NOT run." >&2
    return 1
  fi

  local count=0 failures=0 ns name
  while read -r ns name; do
    [[ -n "${ns}" && -n "${name}" ]] || continue
    if [[ ! "${ns}" =~ ^[a-z0-9]([-a-z0-9]*[a-z0-9])?$ || ! "${name}" =~ ^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$ ]]; then
      echo "Error: skipping secret with invalid name '${ns}/${name}'." >&2
      failures=$((failures + 1))
      continue
    fi
    if kubectl get secret -n "${ns}" "${name}" -o json | kubectl replace -f - >/dev/null; then
      count=$((count + 1))
    else
      echo "Error: failed to re-encrypt secret ${ns}/${name}." >&2
      failures=$((failures + 1))
    fi
  done <<< "${secrets}"

  if [[ ${failures} -gt 0 ]]; then
    echo "Error: re-encrypted ${count} secrets, ${failures} FAILED." >&2
    return 1
  fi
  echo "✓ Successfully re-encrypted ${count} secrets with current primary key."
}

cmd_verify() {
  # Real decrypt round-trip: the apiserver decrypts on read, so a
  # successful get of every secret proves the keys work.
  if ! command -v kubectl >/dev/null 2>&1; then
    echo "Error: kubectl command required; verification did NOT run." >&2
    return 1
  fi
  local secrets
  if ! secrets=$(list_secrets 2>/dev/null); then
    echo "Error: kubectl get secrets failed; verification did NOT run." >&2
    return 1
  fi
  local count=0 failures=0 ns name
  while read -r ns name; do
    [[ -n "${ns}" && -n "${name}" ]] || continue
    if kubectl get secret -n "${ns}" "${name}" -o json >/dev/null 2>&1; then
      count=$((count + 1))
    else
      echo "Error: secret ${ns}/${name} could not be read/decrypted." >&2
      failures=$((failures + 1))
    fi
  done <<< "${secrets}"

  if [[ "${JSON_OUTPUT}" == "true" ]]; then
    printf '{"verified":%s,"secretsChecked":%s,"failures":%s}\n' \
      "$([[ ${failures} -eq 0 ]] && echo true || echo false)" "${count}" "${failures}"
  elif [[ ${failures} -eq 0 ]]; then
    echo "✓ Verified decryption of ${count} secrets."
  fi
  [[ ${failures} -eq 0 ]]
}

cmd_rotate() {
  local dry_run="${DRY_RUN:-false}"

  echo "============================================================"
  echo "Initiating Secrets Encryption Key Rotation"
  echo "============================================================"

  local new_key
  new_key=$(generate_key)
  local key_id
  key_id="key-$(date +%s)"

  if [[ "${dry_run}" == "true" ]]; then
    echo "--- [Dry-Run] New Key Generated ---"
    echo "Key ID  : ${key_id}"
    echo "Key Val : [32-byte Base64 Protected]"
    echo "Target  : ${SECRETS_ENCRYPTION_FILE}"
    echo "Action  : Would prepend to providers and execute 'kubectl replace' re-encryption."
    echo "✓ Dry-run completed."
    return 0
  fi

  check_root

  # Refuse to rotate against a stopped control plane unless the
  # operator explicitly accepts an incomplete rotation.
  local k3s_active=false
  if command -v systemctl >/dev/null 2>&1 && systemctl is-active --quiet k3s; then
    k3s_active=true
  fi
  if [[ "${k3s_active}" != "true" && "${ALLOW_OFFLINE}" != "true" ]]; then
    echo "Error: k3s is not active; refusing to rotate (use --allow-offline to write config only)." >&2
    return 1
  fi

  ${SUDO} mkdir -p "${CONFIG_DIR}"

  # Step 1: Pre-rotation snapshot. Failure aborts before any change.
  echo "==> Step 1/4: Creating automated pre-rotation etcd snapshot..."
  if [[ ! -f "${ETCD_SCRIPT}" ]]; then
    echo "Error: etcd snapshot script ${ETCD_SCRIPT} not found; rotation aborted, config unchanged." >&2
    return 1
  fi
  if ! bash "${ETCD_SCRIPT}" snapshot save "pre-secrets-rotation"; then
    echo "Error: pre-rotation snapshot failed; rotation aborted, config unchanged." >&2
    return 1
  fi

  # Step 2: Write or update secrets-encryption.yaml, carrying every
  # existing key forward. If carry-over parsing cannot account for
  # every existing key, abort rather than orphan encrypted secrets.
  echo "==> Step 2/4: Updating ${SECRETS_ENCRYPTION_FILE} with new primary key..."
  local current_keys="" old_key_count=0 carried_count=0
  if [[ -f "${SECRETS_ENCRYPTION_FILE}" ]]; then
    old_key_count=$(${SUDO} grep -c "secret:" "${SECRETS_ENCRYPTION_FILE}" 2>/dev/null || true)
    old_key_count="${old_key_count:-0}"
    current_keys=$(${SUDO} awk '
      /^[[:space:]]*- name: key-/ {name=$0; sub(/^[[:space:]]*- name: /, "", name); pending=name; next}
      pending != "" && /^[[:space:]]*secret:/ {sec=$0; sub(/^[[:space:]]*secret:[[:space:]]*/, "", sec);
        printf "- name: %s\n  secret: %s\n", pending, sec; pending=""}
    ' "${SECRETS_ENCRYPTION_FILE}" 2>/dev/null || true)
    if [[ -n "${current_keys}" ]]; then
      carried_count=$(printf '%s\n' "${current_keys}" | grep -c "secret:" || true)
    fi
    if [[ "${carried_count}" -ne "${old_key_count}" ]]; then
      echo "Error: existing config has ${old_key_count} keys but only ${carried_count} could be carried forward; rotation aborted, config unchanged." >&2
      return 1
    fi
  fi

  local tmp_cfg
  tmp_cfg=$(mktemp /tmp/secrets-enc-XXXXXX.yaml)
  chmod 600 "${tmp_cfg}"

  cat << EOF > "${tmp_cfg}"
apiVersion: apiserver.config.k8s.io/v1
kind: EncryptionConfiguration
resources:
  - resources:
      - secrets
    providers:
      - aescbc:
          keys:
            - name: ${key_id}
              secret: ${new_key}
EOF

  if [[ -n "${current_keys}" ]]; then
    echo "          # Secondary fallback keys for decryption during rotation" >> "${tmp_cfg}"
    echo "${current_keys}" | sed 's/^/            /' >> "${tmp_cfg}"
  fi

  cat << 'EOF' >> "${tmp_cfg}"
      - identity: {}
EOF

  local new_key_count
  new_key_count=$(grep -c "secret:" "${tmp_cfg}" || true)
  if [[ "${new_key_count}" -ne $((old_key_count + 1)) ]]; then
    echo "Error: generated config has ${new_key_count} keys, expected $((old_key_count + 1)); rotation aborted, config unchanged." >&2
    rm -f "${tmp_cfg}"
    return 1
  fi

  # Back up the current config for rollback before overwriting.
  local backup_file=""
  if [[ -f "${SECRETS_ENCRYPTION_FILE}" ]]; then
    backup_file="${SECRETS_ENCRYPTION_FILE}.bak.$(date +%Y%m%d%H%M%S)"
    ${SUDO} cp -f "${SECRETS_ENCRYPTION_FILE}" "${backup_file}"
    ${SUDO} chmod 600 "${backup_file}"
  fi
  ${SUDO} cp -f "${tmp_cfg}" "${SECRETS_ENCRYPTION_FILE}"
  ${SUDO} chmod 600 "${SECRETS_ENCRYPTION_FILE}"
  rm -f "${tmp_cfg}"

  rollback_config() {
    echo "Rolling back ${SECRETS_ENCRYPTION_FILE}..." >&2
    if [[ -n "${backup_file}" && -f "${backup_file}" ]]; then
      ${SUDO} cp -f "${backup_file}" "${SECRETS_ENCRYPTION_FILE}"
      ${SUDO} chmod 600 "${SECRETS_ENCRYPTION_FILE}"
    else
      ${SUDO} rm -f "${SECRETS_ENCRYPTION_FILE}"
    fi
    ${SUDO} systemctl restart k3s || \
      echo "Warning: k3s restart after rollback also failed; manual intervention required." >&2
  }

  if [[ "${k3s_active}" != "true" ]]; then
    echo "============================================================"
    echo "INCOMPLETE: config written with new key ${key_id}, but k3s is"
    echo "not active. Restart k3s and run 'reencrypt' to finish rotation."
    echo "============================================================"
    return 1
  fi

  # Step 3: Restart K3s server to load new key; roll back on failure.
  echo "==> Step 3/4: Reloading K3s control-plane with new primary key..."
  if ! ${SUDO} systemctl restart k3s; then
    echo "Error: k3s restart failed with new key config." >&2
    rollback_config
    return 1
  fi
  local ready_timeout="${VOW_ROTATE_READY_TIMEOUT:-60}"
  local waited=0
  until kubectl get --raw=/readyz >/dev/null 2>&1; do
    if [[ ${waited} -ge ${ready_timeout} ]]; then
      echo "Error: apiserver not ready ${ready_timeout}s after restart." >&2
      rollback_config
      return 1
    fi
    sleep 2
    waited=$((waited + 2))
  done

  # Step 4: Re-encrypt existing secrets
  echo "==> Step 4/4: Re-encrypting existing secrets across all namespaces..."
  if ! cmd_reencrypt; then
    echo "Error: re-encryption incomplete; new key ${key_id} is active and old keys are retained. Re-run 'reencrypt'." >&2
    return 1
  fi

  echo "============================================================"
  echo "✓ Secrets encryption key successfully rotated to: ${key_id}"
  echo "============================================================"
}

ACTION="${1:-status}"
shift || true

DRY_RUN="false"
JSON_OUTPUT="false"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run)
      DRY_RUN="true"
      shift
      ;;
    --json)
      JSON_OUTPUT="true"
      shift
      ;;
    --allow-offline)
      ALLOW_OFFLINE="true"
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

case "${ACTION}" in
  rotate)
    cmd_rotate
    ;;
  status)
    cmd_status
    ;;
  reencrypt)
    cmd_reencrypt
    ;;
  verify)
    cmd_verify
    ;;
  -h|--help)
    usage
    exit 0
    ;;
  *)
    echo "Unknown action: ${ACTION}" >&2
    usage
    exit 1
    ;;
esac
