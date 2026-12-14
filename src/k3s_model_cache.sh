#!/usr/bin/env bash
# ==============================================================================
# src/k3s_model_cache.sh - Shared Model Cache for Ollama & vLLM Fleets
# ==============================================================================
# Provisions shared RWX persistent volume storage for Ollama and HuggingFace
# model weights, eliminating redundant multi-gigabyte downloads across nodes.
# ==============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [[ "${VOW_NO_PATH_PREFIX:-}" != "1" ]]; then
  export PATH="/usr/local/bin:/usr/local/sbin:/usr/bin:/usr/sbin:/bin:/sbin:${PATH}"
fi

# default.env is never sourced: sourcing executes $(...) in values.

json_escape() {
  local v="$1"
  v=${v//\\/\\\\}
  v=${v//\"/\\\"}
  v=${v//$'\n'/\\n}
  v=${v//$'\r'/\\r}
  v=${v//$'\t'/\\t}
  printf '%s' "${v}"
}
validate_common() {
  if [[ ! "${AI_NAMESPACE}" =~ ^[a-z0-9]([-a-z0-9]*[a-z0-9])?$ ]]; then
    echo "Error: namespace '${AI_NAMESPACE}' is not a valid DNS-1123 label." >&2
    return 1
  fi
  if [[ ! "${STORAGE_CLASS}" =~ ^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$ ]]; then
    echo "Error: storage class '${STORAGE_CLASS}' is not a valid DNS-1123 subdomain." >&2
    return 1
  fi
  if [[ ! "${CACHE_SIZE}" =~ ^[0-9]+(\.[0-9]+)?(Ki|Mi|Gi|Ti|K|M|G|T)?$ ]]; then
    echo "Error: --size '${CACHE_SIZE}' is not a valid resource quantity." >&2
    return 1
  fi
}
require_kubectl() {
  if ! command -v kubectl >/dev/null 2>&1; then
    echo "Error: kubectl unavailable; action did NOT run." >&2
    return 1
  fi
}
AI_NAMESPACE="${AI_NAMESPACE:-ai}"
CACHE_SIZE="${MODEL_CACHE_SIZE:-50Gi}"
STORAGE_CLASS="${MODEL_CACHE_STORAGE_CLASS:-local-path}"
JSON_OUTPUT=false
MODEL_NAME=""
ACTION="${1:-status}"
shift || true

while [[ $# -gt 0 ]]; do
  case "$1" in
    --json)
      JSON_OUTPUT=true
      shift
      ;;
    --namespace|-n)
      [[ $# -ge 2 ]] || { echo "Error: --namespace|-n requires a value." >&2; exit 1; }
      AI_NAMESPACE="$2"
      shift 2
      ;;
    --size)
      [[ $# -ge 2 ]] || { echo "Error: --size requires a value." >&2; exit 1; }
      CACHE_SIZE="$2"
      shift 2
      ;;
    --storage-class)
      [[ $# -ge 2 ]] || { echo "Error: --storage-class requires a value." >&2; exit 1; }
      STORAGE_CLASS="$2"
      shift 2
      ;;
    --model)
      [[ $# -ge 2 ]] || { echo "Error: --model requires a value." >&2; exit 1; }
      MODEL_NAME="$2"
      shift 2
      ;;
    -h|--help)
      cat << 'EOF'
Usage: ./src/k3s_model_cache.sh <action> [options]

Shared LLM weight caching engine for Ollama and vLLM in K3s.

Actions:
  status                        Inspect shared model cache PVC and mounted capacity
  setup                         Deploy shared PVC and HuggingFace/Ollama volume mounts
  preload                       Download and cache a specific LLM into the shared cache

Options:
      --namespace <ns>          Target namespace (default: ai)
      --size <capacity>         Persistent volume capacity (default: 50Gi)
      --storage-class <sc>      StorageClass (default: local-path or longhorn)
      --model <name>            Model tag to preload (e.g., llama3.2, mistral, deepseek-r1)
      --json                    Output status in structured JSON format
  -h, --help                    Show this help message

Examples:
  ./src/k3s_model_cache.sh status --json
  ./src/k3s_model_cache.sh setup --size 100Gi
  ./src/k3s_model_cache.sh preload --model llama3.2
EOF
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

cmd_status() {
  validate_common
  local pvc_exists=false
  local pvc_phase="NotFound"
  local allocated_size="0"
  local cached_count="null"

  if command -v kubectl >/dev/null 2>&1; then
    local phase
    phase=$(kubectl get pvc -n "${AI_NAMESPACE}" k3s-model-cache -o jsonpath='{.status.phase}' 2>/dev/null || true)
    if [[ -n "${phase}" ]]; then
      pvc_exists=true
      pvc_phase="${phase}"
      allocated_size=$(kubectl get pvc -n "${AI_NAMESPACE}" k3s-model-cache -o jsonpath='{.spec.resources.requests.storage}' 2>/dev/null || echo "0")
    fi
  fi

  if [[ "${JSON_OUTPUT}" == "true" ]]; then
    cat << EOF
{
  "namespace": "$(json_escape "${AI_NAMESPACE}")",
  "cachePvcExists": ${pvc_exists},
  "pvcStatus": "$(json_escape "${pvc_phase}")",
  "requestedCapacity": "$(json_escape "${allocated_size}")",
  "cachedModelsCount": ${cached_count}
}
EOF
    return 0
  fi

  echo "============================================================"
  echo "K3s Shared LLM Model Cache Status"
  echo "============================================================"
  echo "Namespace          : ${AI_NAMESPACE}"
  echo "Shared PVC (k3s-model-cache): $( [[ "${pvc_exists}" == "true" ]] && echo "PRESENT (${pvc_phase})" || echo "NOT CREATED" )"
  echo "Capacity Requested : ${allocated_size}"
  echo "Models Cached      : unknown (no in-volume listing source)"
  echo "============================================================"
}

cmd_setup() {
  validate_common
  require_kubectl
  echo "--> Provisioning Shared Model Cache PVC in '${AI_NAMESPACE}' (${CACHE_SIZE})..."
  kubectl create namespace "${AI_NAMESPACE}" --dry-run=client -o yaml | kubectl apply -f -

  cat << EOF | kubectl apply -f -
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: k3s-model-cache
  namespace: ${AI_NAMESPACE}
  labels:
    app.kubernetes.io/name: k3s-model-cache
    app.kubernetes.io/part-of: edge-ai
spec:
  accessModes:
    - ReadWriteMany
  storageClassName: ${STORAGE_CLASS}
  resources:
    requests:
      storage: ${CACHE_SIZE}
EOF

  echo "Shared Model Cache PVC 'k3s-model-cache' created successfully."
}

cmd_preload() {
  validate_common
  require_kubectl
  if [[ -z "${MODEL_NAME}" ]]; then
    echo "Error: --model <name> is required to preload weights (e.g. --model llama3.2)." >&2
    return 1
  fi
  if [[ ! "${MODEL_NAME}" =~ ^[A-Za-z0-9][A-Za-z0-9._:/-]*$ || "${MODEL_NAME}" == *".."* ]]; then
    echo "Error: model '${MODEL_NAME}' contains characters outside a model reference." >&2
    return 1
  fi
  local job_suffix
  job_suffix=$(printf '%s' "${MODEL_NAME}" | tr '[:upper:]' '[:lower:]' | sed 's/[^a-z0-9-]/-/g; s/--*/-/g; s/^-//; s/-$//')
  local job_name="preload-${job_suffix}"
  job_name="${job_name:0:63}"
  job_name="${job_name%-}"
  if [[ ! "${job_name}" =~ ^[a-z0-9]([-a-z0-9]*[a-z0-9])?$ ]]; then
    echo "Error: derived job name '${job_name}' is not a valid DNS-1123 label." >&2
    return 1
  fi

  echo "--> Preloading model '${MODEL_NAME}' into shared cache..."
  kubectl create namespace "${AI_NAMESPACE}" --dry-run=client -o yaml | kubectl apply -f -

  cat << EOF | kubectl apply -f -
apiVersion: batch/v1
kind: Job
metadata:
  name: ${job_name}
  namespace: ${AI_NAMESPACE}
spec:
  ttlSecondsAfterFinished: 120
  template:
    spec:
      restartPolicy: OnFailure
      containers:
        - name: puller
          image: ollama/ollama:latest
          env:
            - name: MODEL_NAME
              value: "${MODEL_NAME}"
          command:
            - /bin/sh
            - -c
            - |
              ollama serve &
              sleep 4
              echo "Pulling model \$MODEL_NAME..."
              ollama pull "\$MODEL_NAME"
          volumeMounts:
            - name: model-volume
              mountPath: /root/.ollama
      volumes:
        - name: model-volume
          persistentVolumeClaim:
            claimName: k3s-model-cache
EOF

  echo "Preload Job '${job_name}' scheduled. Weights downloading into shared cache."
}

case "${ACTION}" in
  status)
    cmd_status
    ;;
  setup)
    cmd_setup
    ;;
  preload)
    cmd_preload
    ;;
  *)
    echo "Unknown action: ${ACTION} (expected status|setup|preload)" >&2
    exit 1
    ;;
esac
