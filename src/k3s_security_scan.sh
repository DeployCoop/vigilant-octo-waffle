#!/usr/bin/env bash
# ==============================================================================
# src/k3s_security_scan.sh - Container Vulnerability & CVE Security Scanner
# ==============================================================================
# Scans running Kubernetes workload images and catalog images for CVEs,
# outdated packages, and misconfigurations using Trivy and in-cluster operators.
# ==============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [[ "${VOW_NO_PATH_PREFIX:-}" != "1" ]]; then
  export PATH="/usr/local/bin:/usr/local/sbin:/usr/bin:/usr/sbin:/bin:/sbin:${HOME}/.local/bin:${PATH}"
fi

# default.env is never sourced: sourcing executes $(...) in values.

TRIVY_VERSION="${TRIVY_VERSION:-0.77.0}"
SEVERITY="${SEVERITY:-CRITICAL,HIGH}"
JSON_OUTPUT=false
TARGET_IMAGE=""
TARGET_NAMESPACE=""
ACTION="${1:-status}"
shift || true

while [[ $# -gt 0 ]]; do
  case "$1" in
    --json)
      JSON_OUTPUT=true
      shift
      ;;
    --image)
      TARGET_IMAGE="$2"
      shift 2
      ;;
    --namespace|-n)
      TARGET_NAMESPACE="$2"
      shift 2
      ;;
    --severity)
      SEVERITY="$2"
      shift 2
      ;;
    -h|--help)
      cat << 'EOF'
Usage: ./src/k3s_security_scan.sh <action> [options]

Container vulnerability and CVE auditing tool for K3s clusters.

Actions:
  status                        Check Trivy CLI & in-cluster operator status
  scan [image]                  Scan container images or cluster workloads for CVEs
  install                       Install Trivy CLI binary locally
  install-operator              Deploy Trivy Operator into the Kubernetes cluster
  report                        Generate comprehensive vulnerability markdown report

Options:
      --image <name>            Specific container image to scan
      --namespace <name>        Filter cluster workload scan by namespace
      --severity <levels>       Severity levels (default: CRITICAL,HIGH)
      --json                    Output findings in structured JSON format
  -h, --help                    Show this help message

Examples:
  ./src/k3s_security_scan.sh status --json
  ./src/k3s_security_scan.sh scan --severity CRITICAL,HIGH
  ./src/k3s_security_scan.sh scan --image rancher/mirrored-coredns-coredns:1.10.1
EOF
      exit 0
      ;;
    --image|--namespace|-n|--severity)
      echo "Error: $1 requires a value." >&2
      exit 1
      ;;
    *)
      # Positional image for `scan <image>`.
      if [[ -z "${TARGET_IMAGE}" && "$1" != -* ]]; then
        TARGET_IMAGE="$1"
        shift
      else
        echo "Unknown option: $1" >&2
        exit 1
      fi
      ;;
  esac
done

json_escape() {
  local v="$1"
  v=${v//\\/\\\\}
  v=${v//\"/\\\"}
  v=${v//$'\n'/\\n}
  v=${v//$'\r'/\\r}
  v=${v//$'\t'/\\t}
  printf '%s' "${v}"
}

validate_inputs() {
  if [[ ! "${SEVERITY}" =~ ^(CRITICAL|HIGH|MEDIUM|LOW|UNKNOWN)(,(CRITICAL|HIGH|MEDIUM|LOW|UNKNOWN))*$ ]]; then
    echo "Error: --severity '${SEVERITY}' must be a comma list of CRITICAL,HIGH,MEDIUM,LOW,UNKNOWN." >&2
    exit 1
  fi
  if [[ -n "${TARGET_NAMESPACE}" && ! "${TARGET_NAMESPACE}" =~ ^[a-z0-9]([-a-z0-9]*[a-z0-9])?$ ]]; then
    echo "Error: namespace '${TARGET_NAMESPACE}' is not a valid DNS-1123 label." >&2
    exit 1
  fi
  if [[ -n "${TARGET_IMAGE}" && ! "${TARGET_IMAGE}" =~ ^[A-Za-z0-9][A-Za-z0-9._:/@-]*$ ]]; then
    echo "Error: image '${TARGET_IMAGE}' contains characters outside an image reference." >&2
    exit 1
  fi
}
validate_inputs

check_root() {
  if [[ $(id -u) -ne 0 ]]; then
    SUDO="sudo"
  else
    SUDO=""
  fi
}

cmd_status() {
  local trivy_cli=false
  local trivy_version="none"
  local operator_running=false
  local scanned_count=0

  if command -v trivy >/dev/null 2>&1; then
    trivy_cli=true
    trivy_version=$(trivy --version 2>/dev/null | head -n 1 | awk '{print $2}' || echo "installed")
  fi

  if command -v kubectl >/dev/null 2>&1; then
    if kubectl get pods -n trivy-system -l app.kubernetes.io/name=trivy-operator --no-headers 2>/dev/null | grep -q "Running"; then
      operator_running=true
    fi
  fi

  if [[ "${JSON_OUTPUT}" == "true" ]]; then
    cat << EOF
{
  "trivyInstalled": ${trivy_cli},
  "trivyVersion": "$(json_escape "${trivy_version}")",
  "operatorInstalled": ${operator_running},
  "defaultSeverity": "$(json_escape "${SEVERITY}")",
  "clusterAuditingReady": $( [[ "${trivy_cli}" == "true" || "${operator_running}" == "true" ]] && echo "true" || echo "false" )
}
EOF
    return 0
  fi

  echo "============================================================"
  echo "K3s Container Security & Vulnerability Status"
  echo "============================================================"
  echo "Trivy CLI Engine      : $( [[ "${trivy_cli}" == "true" ]] && echo "INSTALLED (${trivy_version})" || echo "NOT INSTALLED" )"
  echo "In-Cluster Operator   : $( [[ "${operator_running}" == "true" ]] && echo "RUNNING (trivy-system)" || echo "NOT DEPLOYED" )"
  echo "Default Severity Filter: ${SEVERITY}"
  echo "============================================================"
}

cmd_install_cli() {
  if [[ ! "${TRIVY_VERSION}" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    echo "Error: TRIVY_VERSION '${TRIVY_VERSION}' is not a pinned release version." >&2
    exit 1
  fi
  echo "--> Installing Trivy CLI v${TRIVY_VERSION}..."
  local arch
  arch=$(uname -m)
  case "${arch}" in
    x86_64) arch="64bit" ;;
    aarch64|arm64) arch="ARM64" ;;
    *) echo "Unsupported architecture: ${arch}"; exit 1 ;;
  esac

  local dest_dir="${VOW_INSTALL_DIR:-/usr/local/bin}"
  check_root
  if [[ ! -w "${dest_dir}" && -z "${SUDO}" ]]; then
    dest_dir="${HOME}/.local/bin"
    mkdir -p "${dest_dir}"
  fi

  local tar_url="https://github.com/aquasecurity/trivy/releases/download/v${TRIVY_VERSION}/trivy_${TRIVY_VERSION}_Linux-${arch}.tar.gz"
  local tmp_dir
  tmp_dir=$(mktemp -d)
  trap "rm -rf '${tmp_dir}'" EXIT

  local checksum_url="https://github.com/aquasecurity/trivy/releases/download/v${TRIVY_VERSION}/trivy_${TRIVY_VERSION}_checksums.txt"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL "${tar_url}" -o "${tmp_dir}/trivy.tar.gz"
    curl -fsSL "${checksum_url}" -o "${tmp_dir}/checksums.txt"
  elif command -v wget >/dev/null 2>&1; then
    wget -qO "${tmp_dir}/trivy.tar.gz" "${tar_url}"
    wget -qO "${tmp_dir}/checksums.txt" "${checksum_url}"
  else
    echo "Error: curl or wget is required to install Trivy." >&2
    exit 1
  fi

  # H1: verify the tarball against the release checksums before
  # installing it; missing entry or mismatch fails closed.
  local tar_name="trivy_${TRIVY_VERSION}_Linux-${arch}.tar.gz"
  local expected actual
  expected=$(awk -v n="${tar_name}" '$2 == n || $2 == "*" n {print $1}' "${tmp_dir}/checksums.txt" | head -n 1)
  if [[ -z "${expected}" ]]; then
    echo "Error: no checksum entry for '${tar_name}'; refusing to install unverified Trivy." >&2
    exit 1
  fi
  actual=$(sha256sum "${tmp_dir}/trivy.tar.gz" | awk '{print $1}')
  if [[ "${actual}" != "${expected}" ]]; then
    echo "Error: Trivy checksum mismatch: expected ${expected}, got ${actual}. Refusing to install." >&2
    exit 1
  fi
  echo "Verified ${tar_name} (sha256 ${actual})"

  tar -xzf "${tmp_dir}/trivy.tar.gz" -C "${tmp_dir}"
  if [[ -w "${dest_dir}" ]]; then
    mv "${tmp_dir}/trivy" "${dest_dir}/trivy"
    chmod +x "${dest_dir}/trivy"
  else
    ${SUDO} mv "${tmp_dir}/trivy" "${dest_dir}/trivy"
    ${SUDO} chmod +x "${dest_dir}/trivy"
  fi

  echo "Trivy CLI successfully installed to ${dest_dir}/trivy"
}

cmd_install_operator() {
  if ! command -v helm >/dev/null 2>&1; then
    echo "Error: helm is required to deploy Trivy Operator."
    exit 1
  fi

  echo "--> Adding Aqua Security Helm repository..."
  helm repo add aqua https://aquasecurity.github.io/helm-charts/ --force-update
  helm repo update aqua

  echo "--> Deploying Trivy Operator into trivy-system namespace..."
  helm upgrade --install trivy-operator aqua/trivy-operator \
    --namespace trivy-system \
    --create-namespace \
    --set="trivy.ignoreUnfixed=true" \
    --set="trivy.severity=${SEVERITY}"

  echo "Trivy Operator deployed successfully. Background audits running in trivy-system."
}

cmd_scan() {
  # M2 fail-closed: without Trivy there is no scan and no CLEAN.
  if ! command -v trivy >/dev/null 2>&1; then
    if [[ "${JSON_OUTPUT}" == "true" ]]; then
      echo '{"scannerUnavailable": true, "status": "UNKNOWN", "error": "trivy CLI not installed; images were NOT scanned", "totalImagesScanned": 0, "scannedImages": []}'
    else
      echo "Error: trivy CLI not installed; images were NOT scanned (status UNKNOWN, not CLEAN)." >&2
    fi
    return 1
  fi

  local images=()
  if [[ -n "${TARGET_IMAGE}" ]]; then
    images+=("${TARGET_IMAGE}")
  elif command -v kubectl >/dev/null 2>&1; then
    local cluster_imgs
    if [[ -n "${TARGET_NAMESPACE}" ]]; then
      if ! cluster_imgs=$(kubectl get pods -n "${TARGET_NAMESPACE}" -o jsonpath='{range .items[*]}{range .spec.containers[*]}{.image}{"\n"}{end}{end}' 2>/dev/null); then
        echo "Error: kubectl get pods failed; image list unknown, nothing scanned." >&2
        return 1
      fi
    else
      if ! cluster_imgs=$(kubectl get pods -A -o jsonpath='{range .items[*]}{range .spec.containers[*]}{.image}{"\n"}{end}{end}' 2>/dev/null); then
        echo "Error: kubectl get pods failed; image list unknown, nothing scanned." >&2
        return 1
      fi
    fi
    while IFS= read -r img; do
      [[ -n "${img}" ]] && images+=("${img}")
    done <<< "$(printf '%s\n' "${cluster_imgs}" | sort -u)"
  else
    echo "Error: kubectl unavailable and no --image given; nothing scanned." >&2
    return 1
  fi

  if [[ ${#images[@]} -eq 0 ]]; then
    if [[ "${JSON_OUTPUT}" == "true" ]]; then
      echo '{"status": "UNKNOWN", "error": "no workload images discovered; nothing scanned", "totalImagesScanned": 0, "scannedImages": []}'
    else
      echo "Error: no workload images discovered; nothing scanned (status UNKNOWN, not CLEAN)." >&2
    fi
    return 1
  fi

  local crit_total=0 high_total=0 med_total=0 low_total=0
  local scanned_count=0 unknown_count=0
  local scanned_json_entries=()

  local img
  for img in "${images[@]}"; do
    scanned_count=$((scanned_count + 1))
    local crit=0 high=0 med=0 low=0
    local status="CLEAN"
    local trivy_out
    if ! trivy_out=$(trivy image --severity "${SEVERITY}" --format json --quiet "${img}" 2>/dev/null); then
      status="UNKNOWN"
      unknown_count=$((unknown_count + 1))
    else
      # grep -c prints the count even when it exits 1 on zero matches;
      # never append a fallback 0 (that produced "0\n0").
      crit=$(printf '%s' "${trivy_out}" | grep -c '"Severity": "CRITICAL"' || true)
      high=$(printf '%s' "${trivy_out}" | grep -c '"Severity": "HIGH"' || true)
      med=$(printf '%s' "${trivy_out}" | grep -c '"Severity": "MEDIUM"' || true)
      low=$(printf '%s' "${trivy_out}" | grep -c '"Severity": "LOW"' || true)
      if [[ ${crit} -gt 0 || ${high} -gt 0 ]]; then
        status="VULNERABLE"
      fi
    fi
    crit_total=$((crit_total + crit))
    high_total=$((high_total + high))
    med_total=$((med_total + med))
    low_total=$((low_total + low))
    scanned_json_entries+=("{\"image\":\"$(json_escape "${img}")\",\"status\":\"${status}\",\"critical\":${crit},\"high\":${high},\"medium\":${med},\"low\":${low}}")
  done

  local overall="CLEAN"
  [[ ${crit_total} -gt 0 || ${high_total} -gt 0 ]] && overall="VULNERABLE"
  [[ ${unknown_count} -gt 0 ]] && overall="UNKNOWN"

  if [[ "${JSON_OUTPUT}" == "true" ]]; then
    local entries_joined=""
    local e
    for e in "${scanned_json_entries[@]}"; do
      [[ -n "${entries_joined}" ]] && entries_joined+=","
      entries_joined+="${e}"
    done
    cat << EOF
{
  "status": "${overall}",
  "totalImagesScanned": ${scanned_count},
  "unknownImages": ${unknown_count},
  "vulnerabilities": {
    "critical": ${crit_total},
    "high": ${high_total},
    "medium": ${med_total},
    "low": ${low_total}
  },
  "scannedImages": [
    ${entries_joined}
  ]
}
EOF
  else
    echo "============================================================"
    echo "Security Vulnerability Scan Results: ${overall}"
    echo "============================================================"
    echo "Total Images Scanned : ${scanned_count} (unknown: ${unknown_count})"
    echo "CRITICAL Vulnerabilities: ${crit_total}"
    echo "HIGH Vulnerabilities    : ${high_total}"
    echo "MEDIUM Vulnerabilities  : ${med_total}"
    echo "LOW Vulnerabilities     : ${low_total}"
    echo "============================================================"
  fi

  # Unknown means the scan did not prove cleanliness.
  [[ "${overall}" == "UNKNOWN" ]] && return 1
  return 0
}

case "${ACTION}" in
  status)
    cmd_status
    ;;
  scan)
    cmd_scan
    ;;
  install)
    cmd_install_cli
    ;;
  install-operator)
    cmd_install_operator
    ;;
  report)
    cmd_scan
    ;;
  *)
    echo "Unknown action: ${ACTION} (expected status|scan|install|install-operator|report)" >&2
    exit 1
    ;;
esac
