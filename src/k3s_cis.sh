#!/usr/bin/env bash
# ==============================================================================
# src/k3s_cis.sh - K3s CIS Benchmark Hardening & Security Audit Inspector
# ==============================================================================
# Audits control-plane permissions, secret encryption at rest, API flags,
# and kernel parameters against the CIS Kubernetes Benchmark for K3s.
# ==============================================================================
set -euo pipefail

if [[ "${VOW_NO_PATH_PREFIX:-}" != "1" ]]; then
  export PATH="/usr/local/bin:/usr/local/sbin:/usr/bin:/usr/sbin:/bin:/sbin:${PATH}"
fi

# Env seams for testability; defaults are the real k3s paths.
KUBECONFIG_FILE="${VOW_CIS_KUBECONFIG:-/etc/rancher/k3s/k3s.yaml}"
TOKEN_FILE="${VOW_CIS_TOKEN_FILE:-/var/lib/rancher/k3s/server/token}"
ENCRYPTION_CONFIG="${VOW_CIS_ENCRYPTION_CONFIG:-}"
SYSTEMD_DIR="${VOW_CIS_SYSTEMD_DIR:-/etc/systemd/system}"
CONFIG_DIR="${VOW_CIS_CONFIG_DIR:-/etc/rancher/k3s}"

json_escape() {
  local v="$1"
  v=${v//\\/\\\\}
  v=${v//\"/\\\"}
  v=${v//$'\n'/\\n}
  v=${v//$'\r'/\\r}
  v=${v//$'\t'/\\t}
  printf '%s' "${v}"
}

AS_JSON=false

while [[ $# -gt 0 ]]; do
  case "$1" in
    --json)
      AS_JSON=true
      shift
      ;;
    -h|--help)
      cat << 'EOF'
Usage: ./src/k3s_cis.sh [options]

Audit K3s cluster security against CIS Kubernetes Benchmark guidelines.

Options:
      --json      Output audit results in structured JSON format
  -h, --help      Show this help message
EOF
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

TOTAL_CHECKS=0
PASSED_CHECKS=0
SCORED_CHECKS=0
UNKNOWN_CHECKS=0
declare -a FINDINGS=()

run_check() {
  local id="$1"
  local desc="$2"
  local status="$3"
  local details="$4"
  
  TOTAL_CHECKS=$((TOTAL_CHECKS + 1))
  if [[ "${status}" == "UNKNOWN" ]]; then
    UNKNOWN_CHECKS=$((UNKNOWN_CHECKS + 1))
  else
    SCORED_CHECKS=$((SCORED_CHECKS + 1))
  fi
  if [[ "${status}" == "PASS" ]]; then
    PASSED_CHECKS=$((PASSED_CHECKS + 1))
  fi
  FINDINGS+=("${id}|${desc}|${status}|${details}")
}

# Check 1: Kubeconfig File Permissions (CIS 1.1.1)
if [[ -f "${KUBECONFIG_FILE}" ]]; then
  PERMS=$(stat -c "%a" "${KUBECONFIG_FILE}" 2>/dev/null || stat -f "%Lp" "${KUBECONFIG_FILE}" 2>/dev/null || echo "unknown")
  if [[ "${PERMS}" == "600" || "${PERMS}" == "640" ]]; then
    run_check "CIS-1.1.1" "Kubeconfig permissions" "PASS" "Permissions are ${PERMS} (<= 640)"
  else
    run_check "CIS-1.1.1" "Kubeconfig permissions" "WARN" "Permissions are ${PERMS} (recommended: 600 or 640)"
  fi
else
  run_check "CIS-1.1.1" "Kubeconfig permissions" "UNKNOWN" "No local kubeconfig at ${KUBECONFIG_FILE}; permissions unverified (worker node or remote config)"
fi

# Check 2: Token File Permissions (CIS 1.1.2)
if [[ -f "${TOKEN_FILE}" ]]; then
  TOKEN_PERMS=$(stat -c "%a" "${TOKEN_FILE}" 2>/dev/null || stat -f "%Lp" "${TOKEN_FILE}" 2>/dev/null || echo "unknown")
  if [[ "${TOKEN_PERMS}" == "600" ]]; then
    run_check "CIS-1.1.2" "Cluster join token permissions" "PASS" "Permissions are 600"
  else
    run_check "CIS-1.1.2" "Cluster join token permissions" "WARN" "Permissions are ${TOKEN_PERMS} (recommended: 600)"
  fi
else
  run_check "CIS-1.1.2" "Cluster join token permissions" "UNKNOWN" "No token file at ${TOKEN_FILE}; permissions unverified"
fi

# Check 3: Secrets Encryption at Rest (CIS 1.2.1)
# PASS requires evidence: an encryption config naming an aescbc/
# aesgcm provider with a key, or the exact --secrets-encryption
# flag token on a unit ExecStart line. A comment or substring
# mention anywhere is not evidence.
ENC_FOUND=""
for cand in "${ENCRYPTION_CONFIG}" \
    /var/lib/rancher/k3s/server/cred/encryption-config.json \
    "${CONFIG_DIR}/encryption-config.json" \
    "${CONFIG_DIR}/secrets-encryption.yaml"; do
  if [[ -n "${cand}" && -f "${cand}" ]]; then
    ENC_FOUND="${cand}"
    break
  fi
done
if [[ -n "${ENC_FOUND}" ]]; then
  if grep -Eq '"?(aescbc|aesgcm)"?[[:space:]]*:' "${ENC_FOUND}" && \
     grep -Eq '"?secret"?[[:space:]]*:[[:space:]]*"?[A-Za-z0-9+/=]{16,}' "${ENC_FOUND}"; then
    run_check "CIS-1.2.1" "Kubernetes secrets encryption at rest" "PASS" "AES provider with key in ${ENC_FOUND}"
  else
    run_check "CIS-1.2.1" "Kubernetes secrets encryption at rest" "FAIL" "Encryption config ${ENC_FOUND} has no aescbc/aesgcm provider with a key"
  fi
elif grep -hE '^[[:space:]]*ExecStart=' "${SYSTEMD_DIR}"/k3s*.service 2>/dev/null | \
     grep -Eq '(^|[[:space:]])--secrets-encryption([[:space:]]|=|$)'; then
  run_check "CIS-1.2.1" "Kubernetes secrets encryption at rest" "PASS" "Flag --secrets-encryption on k3s unit ExecStart"
else
  run_check "CIS-1.2.1" "Kubernetes secrets encryption at rest" "WARN" "No encryption config with AES key and no --secrets-encryption ExecStart flag detected"
fi

# Check 4: Kernel Parameters & IP Forwarding (CIS 1.3.1)
IP_FWD=$(sysctl -n net.ipv4.ip_forward 2>/dev/null || true)
if [[ "${IP_FWD}" != "0" && "${IP_FWD}" != "1" ]]; then
  run_check "CIS-1.3.1" "Kernel IPv4 forwarding" "UNKNOWN" "sysctl net.ipv4.ip_forward unreadable"
elif [[ "${IP_FWD}" == "1" ]]; then
  run_check "CIS-1.3.1" "Kernel IPv4 forwarding" "PASS" "net.ipv4.ip_forward=1 enabled"
else
  run_check "CIS-1.3.1" "Kernel IPv4 forwarding" "FAIL" "net.ipv4.ip_forward is disabled"
fi

# Check 5: Inotify Limits (System Reliability)
MAX_WATCHES=$(sysctl -n fs.inotify.max_user_watches 2>/dev/null || true)
if [[ ! "${MAX_WATCHES}" =~ ^[0-9]+$ ]]; then
  run_check "SYS-1.1" "Inotify watches limit" "UNKNOWN" "sysctl fs.inotify.max_user_watches unreadable"
elif [[ ${MAX_WATCHES} -ge 524288 ]]; then
  run_check "SYS-1.1" "Inotify watches limit" "PASS" "${MAX_WATCHES} (>= 524288)"
else
  run_check "SYS-1.1" "Inotify watches limit" "WARN" "${MAX_WATCHES} (run './src/k3s_tune.sh' to increase)"
fi

# Check 6: Maximum File Descriptors
FILE_MAX=$(sysctl -n fs.file-max 2>/dev/null || true)
if [[ ! "${FILE_MAX}" =~ ^[0-9]+$ ]]; then
  run_check "SYS-1.2" "System file descriptor ceiling" "UNKNOWN" "sysctl fs.file-max unreadable"
elif [[ ${FILE_MAX} -ge 1000000 ]]; then
  run_check "SYS-1.2" "System file descriptor ceiling" "PASS" "${FILE_MAX} (>= 1,000,000)"
else
  run_check "SYS-1.2" "System file descriptor ceiling" "WARN" "${FILE_MAX} (recommended: >= 1,048,576)"
fi

# Score Calculation
SCORE="null"
if [[ ${SCORED_CHECKS} -gt 0 ]]; then
  SCORE=$(( (PASSED_CHECKS * 100) / SCORED_CHECKS ))
fi

if [[ "${AS_JSON}" == "true" ]]; then
  echo "{"
  echo "  \"score\": ${SCORE},"
  echo "  \"totalChecks\": ${TOTAL_CHECKS},"
  echo "  \"scoredChecks\": ${SCORED_CHECKS},"
  echo "  \"unknownChecks\": ${UNKNOWN_CHECKS},"
  echo "  \"passedChecks\": ${PASSED_CHECKS},"
  echo '  \"checks\": ['
  for i in "${!FINDINGS[@]}"; do
    IFS="|" read -r cid cdesc cstat cdet <<< "${FINDINGS[$i]}"
    printf '    {"id": "%s", "description": "%s", "status": "%s", "details": "%s"}' \
      "$(json_escape "${cid}")" "$(json_escape "${cdesc}")" "$(json_escape "${cstat}")" "$(json_escape "${cdet}")"
    if [[ $i -lt $(( ${#FINDINGS[@]} - 1 )) ]]; then
      echo ","
    else
      echo ""
    fi
  done
  echo "  ]"
  echo "}"
else
  echo "================================================================================"
  echo "K3s CIS Benchmark & Production Hardening Audit"
  echo "================================================================================"
  echo "Compliance Score : ${SCORE}% (${PASSED_CHECKS}/${SCORED_CHECKS} scored passed, ${UNKNOWN_CHECKS} unknown excluded)"
  echo "--------------------------------------------------------------------------------"
  printf "%-12s %-40s %-8s %s\n" "CHECK ID" "DESCRIPTION" "RESULT" "DETAILS"
  echo "--------------------------------------------------------------------------------"
  for item in "${FINDINGS[@]}"; do
    IFS="|" read -r cid cdesc cstat cdet <<< "${item}"
    printf "%-12s %-40s %-8s %s\n" "${cid}" "${cdesc}" "${cstat}" "${cdet}"
  done
  echo "================================================================================"
  if [[ "${SCORE}" == "100" && ${UNKNOWN_CHECKS} -eq 0 ]]; then
    echo "✓ Cluster conforms to production hardening standards."
  else
    echo "Recommendations: Run './up k3s:tune' to apply kernel and sysctl hardening."
  fi
fi
