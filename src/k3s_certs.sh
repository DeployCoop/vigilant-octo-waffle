#!/usr/bin/env bash
# ==============================================================================
# src/k3s_certs.sh - K3s TLS Certificate Health Inspection & Automated Rotation
# ==============================================================================
# Inspects expiration dates for all cluster TLS certificates (apiserver, etcd,
# clients, CAs) and performs safe, non-disruptive certificate rotation.
# ==============================================================================
set -euo pipefail

if [[ "${VOW_NO_PATH_PREFIX:-}" != "1" ]]; then
  export PATH="/usr/local/bin:/usr/local/sbin:/usr/bin:/usr/sbin:/bin:/sbin:${PATH}"
fi

json_escape() {
  local v="$1"
  v=${v//\\/\\\\}
  v=${v//\"/\\\"}
  v=${v//$'\n'/\\n}
  v=${v//$'\r'/\\r}
  v=${v//$'\t'/\\t}
  printf '%s' "${v}"
}

TLS_DIR="${VOW_K3S_TLS_DIR:-/var/lib/rancher/k3s/server/tls}"

usage() {
  cat << 'EOF'
Usage: ./src/k3s_certs.sh <action> [options]

Production TLS certificate lifecycle management for K3s.

Actions:
  check                       Inspect all TLS certificates and print expiration schedule
  rotate                      Rotate all K3s internal certificates and restart service
  rotate-service <service>    Rotate certificate for specific service (e.g. k3s-server, k3s-agent)

Options:
      --json                  Output certificate inspection in structured JSON format
      --warn-days <N>         Warn if any certificate expires within N days (default: 30)
  -h, --help                  Show this help message

Examples:
  # Check certificate expiration dates:
  ./src/k3s_certs.sh check

  # Get JSON report for monitoring/Prometheus:
  ./src/k3s_certs.sh check --json

  # Rotate all certificates:
  ./src/k3s_certs.sh rotate
EOF
}

check_root() {
  if [[ $(id -u) -ne 0 ]]; then
    SUDO="sudo"
  else
    SUDO=""
  fi
}

cmd_check() {
  local as_json=false
  local warn_days=30
  
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --json)
        as_json=true
        shift
        ;;
      --warn-days)
        [[ $# -ge 2 ]] || { echo "Error: --warn-days requires a value." >&2; return 1; }
        warn_days="$2"
        shift 2
        ;;
      *)
        echo "Unknown option: $1" >&2
        return 1
        ;;
    esac
  done

  if [[ ! "${warn_days}" =~ ^[0-9]+$ ]]; then
    echo "Error: --warn-days must be a non-negative integer." >&2
    return 1
  fi
  check_root

  if [[ ! -d "${TLS_DIR}" ]]; then
    if [[ "${as_json}" == "true" ]]; then
      printf '{"status": "UNKNOWN", "warning": true, "error": "TLS directory not found: %s", "certificates": []}\n' "$(json_escape "${TLS_DIR}")"
    else
      echo "Error: TLS directory not found at ${TLS_DIR}; certificate health unknown." >&2
    fi
    return 1
  fi

  local now_ts
  now_ts=$(date +%s)
  local cert_list=()

  # Find all .crt files
  while IFS= read -r cert_file; do
    if [[ -f "${cert_file}" ]]; then
      cert_list+=("${cert_file}")
    fi
  done < <(${SUDO} find "${TLS_DIR}" -type f -name "*.crt" 2>/dev/null || true)

  if [[ ${#cert_list[@]} -eq 0 ]]; then
    if [[ "${as_json}" == "true" ]]; then
      echo '{"status": "UNKNOWN", "warning": true, "error": "no certificates found", "certificates": []}'
    else
      echo "Error: no certificates found in ${TLS_DIR}; health unknown." >&2
    fi
    return 1
  fi

  # First pass: compute entries and overall warning/expired state.
  local entries=()
  local any_warning=false any_expired=false
  local cert
  for cert in "${cert_list[@]}"; do
    local rel_name="${cert#${TLS_DIR}/}"
    local enddate_str
    enddate_str=$(${SUDO} openssl x509 -enddate -noout -in "${cert}" 2>/dev/null | cut -d= -f2 || true)
    local exp_ts=0 days_left=0 parse_ok=false
    if [[ -n "${enddate_str}" ]]; then
      exp_ts=$(date -d "${enddate_str}" +%s 2>/dev/null || echo "0")
      if [[ ${exp_ts} -gt 0 ]]; then
        days_left=$(( (exp_ts - now_ts) / 86400 ))
        parse_ok=true
      fi
    fi
    local is_warning=false
    if [[ "${parse_ok}" != "true" || ${days_left} -le ${warn_days} ]]; then
      is_warning=true
      any_warning=true
    fi
    if [[ "${parse_ok}" == "true" && ${days_left} -le 0 ]]; then
      any_expired=true
    fi
    entries+=("${rel_name}|${cert}|${enddate_str:-Unknown}|${days_left}|${is_warning}")
  done

  if [[ "${as_json}" == "true" ]]; then
    echo "{"
    if [[ "${any_expired}" == "true" ]]; then
      echo '  "status": "EXPIRED",'
    elif [[ "${any_warning}" == "true" ]]; then
      echo '  "status": "WARNING",'
    else
      echo '  "status": "HEALTHY",'
    fi
    echo "  \"warning\": ${any_warning},"
    echo '  "certificates": ['
    local first=true
    local entry rel_name cert enddate_str days_left is_warning
    for entry in "${entries[@]}"; do
      IFS="|" read -r rel_name cert enddate_str days_left is_warning <<< "${entry}"
      if [[ "${first}" == "true" ]]; then
        first=false
      else
        echo ","
      fi
      printf '    {"name": "%s", "path": "%s", "expiresAt": "%s", "daysRemaining": %d, "warning": %s}' \
        "$(json_escape "${rel_name}")" "$(json_escape "${cert}")" \
        "$(json_escape "${enddate_str}")" "${days_left}" "${is_warning}"
    done
    echo ""
    echo "  ]"
    echo "}"
    [[ "${any_warning}" == "true" ]] && return 1
    return 0
  else
    echo "================================================================================"
    echo "K3s TLS Certificate Health Inspection (${TLS_DIR})"
    echo "================================================================================"
    printf "%-35s %-25s %-15s %s\n" "CERTIFICATE" "EXPIRATION DATE" "DAYS REMAINING" "STATUS"
    echo "--------------------------------------------------------------------------------"
    local entry rel_name cert enddate_str days_left is_warning status_label
    for entry in "${entries[@]}"; do
      IFS="|" read -r rel_name cert enddate_str days_left is_warning <<< "${entry}"
      status_label="✓ OK"
      if [[ "${is_warning}" == "true" ]]; then
        status_label="⚠️ EXPIRES SOON"
      fi
      if [[ ${days_left} -le 0 ]]; then
        status_label="❌ EXPIRED"
      fi
      printf "%-35s %-25s %-15s %s\n" "${rel_name}" "${enddate_str:0:24}" "${days_left} days" "${status_label}"
    done
    echo "================================================================================"
    if [[ "${any_warning}" == "true" ]]; then
      echo "⚠️ Some certificates require rotation! Run './src/k3s_certs.sh rotate' to renew."
      return 1
    fi
    echo "✓ All cluster certificates are healthy and within valid lifetime."
  fi
}

cmd_rotate() {
  check_root
  echo "============================================================"
  echo "Rotating K3s Cluster TLS Certificates..."
  echo "============================================================"
  if command -v k3s >/dev/null 2>&1; then
    echo "1. Executing certificate rotation..."
    ${SUDO} k3s certificate rotate
    echo "2. Restarting k3s service to load renewed certificates..."
    ${SUDO} systemctl restart k3s
    echo "✓ Certificates rotated and services reloaded successfully."
    echo ""
    cmd_check
  else
    echo "Error: k3s binary not found in path." >&2
    exit 1
  fi
}

cmd_rotate_service() {
  local service="${1:-}"
  if [[ ! "${service}" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]]; then
    echo "Error: rotate-service requires a valid service name (e.g. apiserver, controller-manager, scheduler, etcd, k3s-server, k3s-agent)." >&2
    return 1
  fi
  check_root
  if ! command -v k3s >/dev/null 2>&1; then
    echo "Error: k3s binary not found in path; certificate NOT rotated." >&2
    return 1
  fi
  echo "Rotating certificate for service '${service}'..."
  ${SUDO} k3s certificate rotate --service "${service}"
  echo "Restarting k3s service to load renewed certificate..."
  ${SUDO} systemctl restart k3s
  echo "✓ Certificate for '${service}' rotated and service reloaded."
  cmd_check
}

ACTION="${1:-check}"
shift || true

case "${ACTION}" in
  check)
    cmd_check "$@"
    ;;
  rotate)
    cmd_rotate
    ;;
  rotate-service)
    cmd_rotate_service "$@"
    ;;
  -h|--help)
    usage
    exit 0
    ;;
  *)
    usage
    exit 1
    ;;
esac
