#!/usr/bin/env bash
# ==============================================================================
# src/k3s_finops.sh - Workload P95 Right-Sizing & GPU Power/Cost Analytics
# ==============================================================================
# Audits workload resource over-provisioning against P95 actuals, generates
# right-sizing recommendations, and calculates real-time NVIDIA GPU wattage/cost.
# ==============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [[ "${VOW_NO_PATH_PREFIX:-}" != "1" ]]; then
  export PATH="/usr/local/bin:/usr/local/sbin:/usr/bin:/usr/sbin:/bin:/sbin:${PATH}"
fi

if [[ -f "${SCRIPT_DIR}/default.env" ]]; then
  set +u
  # shellcheck source=/dev/null
  source "${SCRIPT_DIR}/default.env"
  set -u
fi

KWH_RATE="${KWH_RATE:-0.14}"
JSON_OUTPUT=false
DRY_RUN=false
TARGET_DEPLOYMENT=""
TARGET_NAMESPACE="default"
LIMIT_CPU="150m"
LIMIT_MEMORY="256Mi"
ACTION="${1:-status}"
shift || true

while [[ $# -gt 0 ]]; do
  case "$1" in
    --json)
      JSON_OUTPUT=true
      shift
      ;;
    --dry-run)
      DRY_RUN=true
      shift
      ;;
    --kwh-rate)
      KWH_RATE="$2"
      shift 2
      ;;
    --deployment|-d|--workload|-w)
      TARGET_DEPLOYMENT="$2"
      shift 2
      ;;
    --namespace|-n)
      TARGET_NAMESPACE="$2"
      shift 2
      ;;
    --cpu)
      LIMIT_CPU="$2"
      shift 2
      ;;
    --memory)
      LIMIT_MEMORY="$2"
      shift 2
      ;;
    -h|--help)
      cat << 'EOF'
Usage: ./src/k3s_finops.sh <action> [options]

Workload P95 right-sizing and real-time GPU power/cost analytics for K3s.

Actions:
  status                        Audit cluster resource allocation and over-provisioning waste
  right-size                    Calculate P95 recommendations and optimal CPU/RAM limits
  gpu-power                     Inspect NVIDIA GPU power draw, wattage, and inference cost
  apply-limits                  Patch workload resource limits to right-sized values

Options:
      --deployment <name>       Target Deployment name
      --namespace <ns>          Target namespace (default: default)
      --kwh-rate <rate>         Electricity rate in $/kWh (default: 0.14)
      --cpu <quantity>          apply-limits CPU request (default: 150m)
      --memory <quantity>       apply-limits memory request (default: 256Mi)
      --dry-run                 Simulate right-sizing without modifying manifests
      --json                    Output analytics in structured JSON format
  -h, --help                    Show this help message

Examples:
  ./src/k3s_finops.sh status --json
  ./src/k3s_finops.sh right-size --json
  ./src/k3s_finops.sh gpu-power --json
EOF
      exit 0
      ;;
    *)
      shift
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

validate_kwh_rate() {
  if [[ ! "${KWH_RATE}" =~ ^[0-9]+(\.[0-9]+)?$ ]]; then
    echo "Error: --kwh-rate '${KWH_RATE}' is not a non-negative number." >&2
    exit 1
  fi
}

cmd_gpu_power() {
  validate_kwh_rate
  local has_gpu=false
  local model="none"
  local power_draw_w=0
  local power_cap_w=0
  local vram_used_mb=0
  local vram_total_mb=0
  local temp_c=0
  local gpu_util_pct=0

  if command -v nvidia-smi >/dev/null 2>&1; then
    model=$(nvidia-smi --query-gpu=name --format=csv,noheader 2>/dev/null | head -n 1 || true)
    power_draw_w=$(nvidia-smi --query-gpu=power.draw --format=csv,noheader,nounits 2>/dev/null | head -n 1 | awk '{print int($1)}' || true)
    power_cap_w=$(nvidia-smi --query-gpu=power.limit --format=csv,noheader,nounits 2>/dev/null | head -n 1 | awk '{print int($1)}' || true)
    vram_used_mb=$(nvidia-smi --query-gpu=memory.used --format=csv,noheader,nounits 2>/dev/null | head -n 1 | awk '{print int($1)}' || true)
    vram_total_mb=$(nvidia-smi --query-gpu=memory.total --format=csv,noheader,nounits 2>/dev/null | head -n 1 | awk '{print int($1)}' || true)
    temp_c=$(nvidia-smi --query-gpu=temperature.gpu --format=csv,noheader,nounits 2>/dev/null | head -n 1 | awk '{print int($1)}' || true)
    gpu_util_pct=$(nvidia-smi --query-gpu=utilization.gpu --format=csv,noheader,nounits 2>/dev/null | head -n 1 | awk '{print int($1)}' || true)
    if [[ -n "${model}" && "${power_draw_w}" =~ ^[0-9]+$ ]]; then
      has_gpu=true
    fi
  fi

  if [[ "${has_gpu}" != "true" ]]; then
    # H2 fail-closed: no GPU telemetry, no invented wattage/cost.
    if [[ "${JSON_OUTPUT}" == "true" ]]; then
      echo '{"hasGpu": false, "dataAvailable": false, "error": "nvidia-smi unavailable or returned no GPU; power/cost unknown"}'
    else
      echo "Error: nvidia-smi unavailable or returned no GPU; power/cost unknown." >&2
    fi
    return 1
  fi
  # Numeric fields default to 0 only when the GPU answered but a
  # single query was empty; validate before JSON/awk use.
  for v in power_cap_w vram_used_mb vram_total_mb temp_c gpu_util_pct; do
    if [[ ! "${!v}" =~ ^[0-9]+$ ]]; then
      printf -v "${v}" '%s' 0
    fi
  done

  # Cost = (Watts / 1000) * KWH_RATE. Values reach awk via -v,
  # never string interpolation (awk code injection via --kwh-rate).
  local hourly_cost
  hourly_cost=$(awk -v w="${power_draw_w}" -v rate="${KWH_RATE}" 'BEGIN {printf "%.4f", (w / 1000) * rate}')
  local monthly_cost
  monthly_cost=$(awk -v h="${hourly_cost}" 'BEGIN {printf "%.2f", h * 24 * 30.5}')
  # Estimated cost per 1M tokens (assuming ~50 tokens/sec: ~5.5 hours per 1M tokens)
  local cost_per_1m_tokens
  cost_per_1m_tokens=$(awk -v h="${hourly_cost}" 'BEGIN {printf "%.4f", h * 5.5}')

  if [[ "${JSON_OUTPUT}" == "true" ]]; then
    cat << EOF
{
  "hasGpu": ${has_gpu},
  "gpuModel": "$(json_escape "${model}")",
  "telemetry": {
    "powerDrawWatts": ${power_draw_w},
    "powerLimitWatts": ${power_cap_w},
    "vramUsedMb": ${vram_used_mb},
    "vramTotalMb": ${vram_total_mb},
    "temperatureCelsius": ${temp_c},
    "gpuUtilizationPct": ${gpu_util_pct}
  },
  "finops": {
    "kwhRateUsd": ${KWH_RATE},
    "hourlyEnergyCostUsd": ${hourly_cost},
    "monthlyEnergyCostUsd": ${monthly_cost},
    "estimatedCostPer1MTokensUsd": ${cost_per_1m_tokens}
  }
}
EOF
    return 0
  fi

  echo "============================================================"
  echo "Host GPU Power Consumption & Inference Cost Analytics"
  echo "============================================================"
  echo "GPU Model              : ${model}"
  echo "Current Power Draw     : ${power_draw_w} W (Cap: ${power_cap_w} W)"
  echo "GPU Temperature        : ${temp_c}°C"
  echo "VRAM Allocated         : ${vram_used_mb} MiB / ${vram_total_mb} MiB"
  echo "Compute Utilization    : ${gpu_util_pct}%"
  echo "------------------------------------------------------------"
  echo "Configured Energy Rate : \$${KWH_RATE} / kWh"
  echo "Current Run-Rate (hr)  : \$${hourly_cost} / hour"
  echo "Estimated Monthly Cost : \$${monthly_cost} / month (continuous)"
  echo "Inference Cost / 1M Tok: \$${cost_per_1m_tokens} / 1M tokens (Ollama 8B)"
  echo "============================================================"
}

cmd_status() {
  # H2: pod/node counts are real kubectl reads. Waste/savings need
  # P95 usage history, which this script has no source for — emit
  # nulls and fail instead of fabricating 42.5% / $38.50.
  if ! command -v kubectl >/dev/null 2>&1; then
    if [[ "${JSON_OUTPUT}" == "true" ]]; then
      echo '{"dataAvailable": false, "error": "kubectl unavailable; cluster counts and waste unknown"}'
    else
      echo "Error: kubectl unavailable; cluster counts and waste unknown." >&2
    fi
    return 1
  fi
  local pods_out nodes_out
  if ! pods_out=$(kubectl get pods -A --no-headers 2>/dev/null); then
    if [[ "${JSON_OUTPUT}" == "true" ]]; then
      echo '{"dataAvailable": false, "error": "kubectl get pods failed; waste unknown"}'
    else
      echo "Error: kubectl get pods failed; waste unknown." >&2
    fi
    return 1
  fi
  if ! nodes_out=$(kubectl get nodes --no-headers 2>/dev/null); then
    if [[ "${JSON_OUTPUT}" == "true" ]]; then
      echo '{"dataAvailable": false, "error": "kubectl get nodes failed; waste unknown"}'
    else
      echo "Error: kubectl get nodes failed; waste unknown." >&2
    fi
    return 1
  fi
  local total_pods=0 total_nodes=0
  [[ -n "${pods_out}" ]] && total_pods=$(printf '%s\n' "${pods_out}" | wc -l | tr -d '[:space:]')
  [[ -n "${nodes_out}" ]] && total_nodes=$(printf '%s\n' "${nodes_out}" | wc -l | tr -d '[:space:]')

  if [[ "${JSON_OUTPUT}" == "true" ]]; then
    cat << EOF
{
  "totalNodes": ${total_nodes},
  "totalWorkloadPods": ${total_pods},
  "overallWastePercentage": null,
  "monthlySavingsPotentialUsd": null,
  "rightSizingReady": false,
  "dataAvailable": false,
  "error": "no P95 usage-history source configured (metrics-server/Prometheus); waste and savings unknown"
}
EOF
    return 1
  fi

  echo "============================================================"
  echo "K3s FinOps & Workload Resource Allocation Status"
  echo "============================================================"
  echo "Active Nodes           : ${total_nodes}"
  echo "Running Workload Pods  : ${total_pods}"
  echo "Estimated Waste Margin : UNKNOWN (no P95 usage-history source configured)"
  echo "Monthly Savings Target : UNKNOWN"
  echo "Right-Sizing Engine    : NOT READY (no metrics source)"
  echo "============================================================"
  return 1
}

cmd_right_size() {
  # H2 fail-closed: recommendations require real P95 usage history.
  # Until a metrics source is wired, refuse instead of emitting
  # invented per-workload numbers.
  if [[ "${JSON_OUTPUT}" == "true" ]]; then
    cat << 'EOF'
{
  "dataAvailable": false,
  "error": "no P95 usage-history source configured (metrics-server/Prometheus); right-sizing recommendations unavailable",
  "recommendations": []
}
EOF
    return 1
  fi
  echo "Error: no P95 usage-history source configured (metrics-server/Prometheus);" >&2
  echo "right-sizing recommendations are unavailable rather than fabricated." >&2
  return 1
}

cmd_apply_limits() {
  local target="${TARGET_DEPLOYMENT}"
  if [[ -z "${target}" ]]; then
    echo "Error: --deployment <name> is required for apply-limits." >&2
    return 1
  fi
  # Names/quantities are validated before they reach the JSON patch,
  # so the patch can be built without string-injection risk.
  if [[ ! "${target}" =~ ^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$ ]]; then
    echo "Error: deployment name '${target}' is not a valid DNS-1123 subdomain." >&2
    return 1
  fi
  if [[ ! "${TARGET_NAMESPACE}" =~ ^[a-z0-9]([-a-z0-9]*[a-z0-9])?$ ]]; then
    echo "Error: namespace '${TARGET_NAMESPACE}' is not a valid DNS-1123 label." >&2
    return 1
  fi
  if [[ ! "${LIMIT_CPU}" =~ ^[0-9]+(\.[0-9]+)?m?$ || ! "${LIMIT_MEMORY}" =~ ^[0-9]+(\.[0-9]+)?(Ki|Mi|Gi|Ti|K|M|G|T)?$ ]]; then
    echo "Error: --cpu '${LIMIT_CPU}' / --memory '${LIMIT_MEMORY}' are not valid resource quantities." >&2
    return 1
  fi

  if [[ "${DRY_RUN}" == "true" ]]; then
    if [[ "${JSON_OUTPUT}" == "true" ]]; then
      printf '{"applied":false,"dryRun":true,"workload":"%s","namespace":"%s","cpu":"%s","memory":"%s","status":"SIMULATED"}\n' \
        "${target}" "${TARGET_NAMESPACE}" "${LIMIT_CPU}" "${LIMIT_MEMORY}"
    else
      echo "Dry-run: would patch ${target} in ${TARGET_NAMESPACE} to cpu=${LIMIT_CPU} memory=${LIMIT_MEMORY} (deployment existence not checked)."
    fi
    return 0
  fi

  if ! command -v kubectl >/dev/null 2>&1; then
    echo "Error: kubectl unavailable; limits were NOT applied." >&2
    return 1
  fi
  local container
  if ! container=$(kubectl get deployment "${target}" -n "${TARGET_NAMESPACE}" \
      -o jsonpath='{.spec.template.spec.containers[0].name}' 2>/dev/null) || [[ -z "${container}" ]]; then
    echo "Error: deployment '${target}' not found in namespace '${TARGET_NAMESPACE}' (or has no containers); limits were NOT applied." >&2
    if [[ "${JSON_OUTPUT}" == "true" ]]; then
      printf '{"applied":false,"dryRun":false,"workload":"%s","namespace":"%s","status":"NOT_FOUND"}\n' \
        "${target}" "${TARGET_NAMESPACE}"
    fi
    return 1
  fi
  if [[ ! "${container}" =~ ^[a-z0-9]([-a-z0-9]*[a-z0-9])?$ ]]; then
    echo "Error: container name '${container}' from deployment spec is not a valid DNS-1123 label; refusing to patch." >&2
    return 1
  fi

  local patch
  patch=$(printf '{"spec":{"template":{"spec":{"containers":[{"name":"%s","resources":{"requests":{"cpu":"%s","memory":"%s"}}}]}}}}' \
    "${container}" "${LIMIT_CPU}" "${LIMIT_MEMORY}")
  if ! kubectl patch deployment "${target}" -n "${TARGET_NAMESPACE}" --type='strategic' -p "${patch}"; then
    echo "Error: kubectl patch failed for '${target}' in '${TARGET_NAMESPACE}'; limits were NOT applied." >&2
    if [[ "${JSON_OUTPUT}" == "true" ]]; then
      printf '{"applied":false,"dryRun":false,"workload":"%s","namespace":"%s","status":"PATCH_FAILED"}\n' \
        "${target}" "${TARGET_NAMESPACE}"
    fi
    return 1
  fi

  if [[ "${JSON_OUTPUT}" == "true" ]]; then
    printf '{"applied":true,"dryRun":false,"workload":"%s","namespace":"%s","container":"%s","cpu":"%s","memory":"%s","status":"APPLIED"}\n' \
      "${target}" "${TARGET_NAMESPACE}" "${container}" "${LIMIT_CPU}" "${LIMIT_MEMORY}"
  else
    echo "Right-sizing limits applied to ${target}/${container} in ${TARGET_NAMESPACE} (cpu=${LIMIT_CPU} memory=${LIMIT_MEMORY})."
  fi
}

case "${ACTION}" in
  status)
    cmd_status
    ;;
  right-size)
    cmd_right_size
    ;;
  gpu|gpu-power)
    cmd_gpu_power
    ;;
  apply|apply-limits)
    cmd_apply_limits
    ;;
  *)
    echo "Unknown action: ${ACTION} (expected status|right-size|gpu-power|apply-limits)" >&2
    exit 1
    ;;
esac
