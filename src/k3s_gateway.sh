#!/usr/bin/env bash
# ==============================================================================
# src/k3s_gateway.sh - Kubernetes Gateway API v1.7 & L7 Canary Router
# ==============================================================================
# Manages official Kubernetes Gateway API CRDs, Gateway instances, and HTTPRoute
# weighted canary traffic shifting (e.g. 90% stable / 10% canary).
# ==============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [[ "${VOW_NO_PATH_PREFIX:-}" != "1" ]]; then
  export PATH="/usr/local/bin:/usr/local/sbin:/usr/bin:/usr/sbin:/bin:/sbin:${PATH}"
fi

# default.env is parsed for THIS_DOMAIN only, never sourced.
if [[ -z "${THIS_DOMAIN:-}" && -f "${SCRIPT_DIR}/default.env" ]]; then
  THIS_DOMAIN=$(sed -n 's/^THIS_DOMAIN=//p' "${SCRIPT_DIR}/default.env" | head -n 1 | tr -d '"')
  export THIS_DOMAIN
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
valid_dns1123_label() { [[ "$1" =~ ^[a-z0-9]([-a-z0-9]*[a-z0-9])?$ ]]; }
valid_dns1123_subdomain() { [[ "$1" =~ ^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$ ]]; }
valid_hostname() { [[ "$1" =~ ^[A-Za-z0-9]([-A-Za-z0-9.]*[A-Za-z0-9])?$ && "$1" != *".."* ]]; }
GATEWAY_API_VERSION="${GATEWAY_API_VERSION:-v1.7.0}"
DOMAIN="${THIS_DOMAIN:-127.0.0.1.sslip.io}"
JSON_OUTPUT=false
DRY_RUN=false
ROUTE_NAME=""
STABLE_SVC=""
CANARY_SVC=""
CANARY_WEIGHT=10
STABLE_WEIGHT=""
PORT=80
NAMESPACE="default"
GATEWAY_NAME="vigilant-gateway"
HOSTNAME_OVERRIDE=""
PATH_PREFIX=""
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
    --route|--name)
      [[ $# -ge 2 ]] || { echo "Error: $1 requires a value." >&2; exit 1; }
      ROUTE_NAME="$2"
      shift 2
      ;;
    --namespace|-n)
      [[ $# -ge 2 ]] || { echo "Error: --namespace requires a value." >&2; exit 1; }
      NAMESPACE="$2"
      shift 2
      ;;
    --gateway-name)
      [[ $# -ge 2 ]] || { echo "Error: --gateway-name requires a value." >&2; exit 1; }
      GATEWAY_NAME="$2"
      shift 2
      ;;
    --domain)
      [[ $# -ge 2 ]] || { echo "Error: --domain requires a value." >&2; exit 1; }
      DOMAIN="$2"
      shift 2
      ;;
    --hostname)
      [[ $# -ge 2 ]] || { echo "Error: --hostname requires a value." >&2; exit 1; }
      HOSTNAME_OVERRIDE="$2"
      shift 2
      ;;
    --prefix)
      [[ $# -ge 2 ]] || { echo "Error: --prefix requires a value." >&2; exit 1; }
      PATH_PREFIX="$2"
      shift 2
      ;;
    --stable-weight)
      [[ $# -ge 2 ]] || { echo "Error: --stable-weight requires a value." >&2; exit 1; }
      STABLE_WEIGHT="$2"
      shift 2
      ;;
    --stable-svc)
      [[ $# -ge 2 ]] || { echo "Error: --stable-svc requires a value." >&2; exit 1; }
      STABLE_SVC="$2"
      shift 2
      ;;
    --canary-svc)
      [[ $# -ge 2 ]] || { echo "Error: --canary-svc requires a value." >&2; exit 1; }
      CANARY_SVC="$2"
      shift 2
      ;;
    --canary-weight)
      [[ $# -ge 2 ]] || { echo "Error: --canary-weight requires a value." >&2; exit 1; }
      CANARY_WEIGHT="$2"
      shift 2
      ;;
    --port)
      [[ $# -ge 2 ]] || { echo "Error: --port requires a value." >&2; exit 1; }
      PORT="$2"
      shift 2
      ;;
    -h|--help)
      cat << 'EOF'
Usage: ./src/k3s_gateway.sh <action> [options]

Kubernetes Gateway API v1.7 orchestrator and weighted canary traffic splitter.

Actions:
  status                        Check Gateway API CRDs, Gateways, and HTTPRoutes
  install-crds                  Deploy official Kubernetes Gateway API standard CRDs
  deploy-gateway                Deploy primary cluster Gateway instance (vigilant-gateway)
  canary                        Deploy/update HTTPRoute with weighted canary splitting
  list-routes                   List active HTTPRoutes in cluster

Options:
      --route <name>            Name of HTTPRoute resource
      --stable-svc <svc>        Stable backend Kubernetes Service name
      --canary-svc <svc>        Canary backend Kubernetes Service name
      --canary-weight <pct>     Canary traffic percentage (0-100, default: 10)
      --port <port>             Target Service port (default: 80)
      --dry-run                 Output generated manifests without applying
      --json                    Output status and route details in structured JSON
  -h, --help                    Show this help message

Examples:
  ./src/k3s_gateway.sh status --json
  ./src/k3s_gateway.sh install-crds
  ./src/k3s_gateway.sh canary --route my-app --stable-svc my-app-v1 --canary-svc my-app-v2 --canary-weight 15
EOF
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

validate_common() {
  if ! valid_dns1123_label "${NAMESPACE}"; then
    echo "Error: namespace '${NAMESPACE}' is not a valid DNS-1123 label." >&2
    return 1
  fi
  if ! valid_dns1123_subdomain "${GATEWAY_NAME}"; then
    echo "Error: gateway name '${GATEWAY_NAME}' is not a valid DNS-1123 subdomain." >&2
    return 1
  fi
  if ! valid_hostname "${DOMAIN}"; then
    echo "Error: domain '${DOMAIN}' is not a valid hostname." >&2
    return 1
  fi
  if [[ ! "${GATEWAY_API_VERSION}" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    echo "Error: GATEWAY_API_VERSION '${GATEWAY_API_VERSION}' is not a pinned release tag." >&2
    return 1
  fi
}

cmd_status() {
  local crds_installed=false
  local gateways_count=0
  local routes_count=0
  local default_gateway_present=false

  if command -v kubectl >/dev/null 2>&1; then
    if kubectl get crd gateways.gateway.networking.k8s.io >/dev/null 2>&1; then
      crds_installed=true
      gateways_count=$(kubectl get gateway -A --no-headers 2>/dev/null | wc -l | tr -d '[:space:]' || true)
      gateways_count="${gateways_count:-0}"
      routes_count=$(kubectl get httproute -A --no-headers 2>/dev/null | wc -l | tr -d '[:space:]' || true)
      routes_count="${routes_count:-0}"
      if kubectl get gateway -n default vigilant-gateway >/dev/null 2>&1; then
        default_gateway_present=true
      fi
    fi
  fi

  if [[ "${JSON_OUTPUT}" == "true" ]]; then
    cat << EOF
{
  "gatewayApiInstalled": ${crds_installed},
  "version": "$(json_escape "${GATEWAY_API_VERSION}")",
  "totalGateways": ${gateways_count},
  "totalHttpRoutes": ${routes_count},
  "defaultGatewayActive": ${default_gateway_present},
  "domain": "$(json_escape "${DOMAIN}")"
}
EOF
    return 0
  fi

  echo "============================================================"
  echo "Kubernetes Gateway API Status"
  echo "============================================================"
  echo "Standard CRDs Installed: $( [[ "${crds_installed}" == "true" ]] && echo "YES (${GATEWAY_API_VERSION})" || echo "NOT INSTALLED" )"
  echo "Active Gateway Instances: ${gateways_count}"
  echo "Active HTTPRoute Rules : ${routes_count}"
  echo "Default Gateway        : $( [[ "${default_gateway_present}" == "true" ]] && echo "ACTIVE (vigilant-gateway)" || echo "NOT DEPLOYED" )"
  echo "Cluster Gateway Domain : ${DOMAIN}"
  echo "============================================================"
}

cmd_install_crds() {
  echo "--> Installing Kubernetes Gateway API Standard CRDs (${GATEWAY_API_VERSION})..."
  local crd_url="https://github.com/kubernetes-sigs/gateway-api/releases/download/${GATEWAY_API_VERSION}/standard-install.yaml"
  
  if [[ "${DRY_RUN}" == "true" ]]; then
    echo "[DRY-RUN] Would apply: ${crd_url}"
    return 0
  fi

  validate_common
  if ! command -v kubectl >/dev/null 2>&1; then
    echo "Error: kubectl unavailable; CRDs were NOT installed." >&2
    return 1
  fi
  kubectl apply -f "${crd_url}"
  echo "Gateway API Standard CRDs successfully installed."
}

cmd_deploy_gateway() {
  validate_common
  echo "--> Deploying primary cluster Gateway (${GATEWAY_NAME})..."
  local manifest
  manifest=$(cat << EOF
apiVersion: gateway.networking.k8s.io/v1
kind: Gateway
metadata:
  name: ${GATEWAY_NAME}
  namespace: ${NAMESPACE}
spec:
  gatewayClassName: cilium
  listeners:
    - name: http
      protocol: HTTP
      port: 80
      hostname: "*.${DOMAIN}"
      allowedRoutes:
        namespaces:
          from: All
EOF
)

  if [[ "${DRY_RUN}" == "true" ]]; then
    echo "${manifest}"
    return 0
  fi

  if ! command -v kubectl >/dev/null 2>&1; then
    echo "Error: kubectl unavailable; Gateway was NOT applied." >&2
    return 1
  fi
  printf '%s\n' "${manifest}" | kubectl apply -f -
  echo "Primary Gateway '${GATEWAY_NAME}' applied successfully."
}

cmd_canary() {
  validate_common
  if [[ -z "${ROUTE_NAME}" || -z "${STABLE_SVC}" || -z "${CANARY_SVC}" ]]; then
    echo "Error: --route/--name, --stable-svc, and --canary-svc are required for canary routing." >&2
    return 1
  fi
  local field value
  for field in ROUTE_NAME STABLE_SVC CANARY_SVC; do
    value="${!field}"
    if ! valid_dns1123_subdomain "${value}"; then
      echo "Error: ${field} '${value}' is not a valid DNS-1123 subdomain." >&2
      return 1
    fi
  done
  if [[ ! "${CANARY_WEIGHT}" =~ ^[0-9]+$ || ${CANARY_WEIGHT} -gt 100 ]]; then
    echo "Error: --canary-weight '${CANARY_WEIGHT}' must be an integer 0-100 (not clamped)." >&2
    return 1
  fi
  local stable_weight
  if [[ -n "${STABLE_WEIGHT}" ]]; then
    if [[ ! "${STABLE_WEIGHT}" =~ ^[0-9]+$ || ${STABLE_WEIGHT} -gt 100 ]]; then
      echo "Error: --stable-weight '${STABLE_WEIGHT}' must be an integer 0-100." >&2
      return 1
    fi
    if [[ $((STABLE_WEIGHT + CANARY_WEIGHT)) -ne 100 ]]; then
      echo "Error: stable (${STABLE_WEIGHT}) + canary (${CANARY_WEIGHT}) weights must sum to 100." >&2
      return 1
    fi
    stable_weight="${STABLE_WEIGHT}"
  else
    stable_weight=$((100 - CANARY_WEIGHT))
  fi
  if [[ ! "${PORT}" =~ ^[0-9]+$ || ${PORT} -lt 1 || ${PORT} -gt 65535 ]]; then
    echo "Error: --port '${PORT}' must be 1-65535." >&2
    return 1
  fi
  local route_hostname="${HOSTNAME_OVERRIDE:-${ROUTE_NAME}.${DOMAIN}}"
  if ! valid_hostname "${route_hostname}"; then
    echo "Error: hostname '${route_hostname}' is not a valid hostname." >&2
    return 1
  fi
  if [[ -n "${PATH_PREFIX}" && ! "${PATH_PREFIX}" =~ ^/[A-Za-z0-9._~/-]*$ ]]; then
    echo "Error: --prefix '${PATH_PREFIX}' must be an absolute URL path without shell/YAML metacharacters." >&2
    return 1
  fi

  echo "--> Generating HTTPRoute '${ROUTE_NAME}' (Stable: ${stable_weight}%, Canary: ${CANARY_WEIGHT}%)..."
  local path_match=""
  if [[ -n "${PATH_PREFIX}" ]]; then
    path_match="        - path:
            type: PathPrefix
            value: ${PATH_PREFIX}
"
  fi

  local manifest
  manifest=$(cat << EOF
apiVersion: gateway.networking.k8s.io/v1
kind: HTTPRoute
metadata:
  name: ${ROUTE_NAME}
  namespace: ${NAMESPACE}
  labels:
    app.kubernetes.io/managed-by: vigilant-octo-waffle
    traffic.routing/type: canary
spec:
  parentRefs:
    - name: ${GATEWAY_NAME}
      namespace: ${NAMESPACE}
  hostnames:
    - "${route_hostname}"
  rules:
    - matches:
${path_match}        - headers:
            - name: x-canary
              value: "true"
      backendRefs:
        - name: ${CANARY_SVC}
          port: ${PORT}
          weight: 100
    - backendRefs:
        - name: ${STABLE_SVC}
          port: ${PORT}
          weight: ${stable_weight}
        - name: ${CANARY_SVC}
          port: ${PORT}
          weight: ${CANARY_WEIGHT}
EOF
)

  if [[ "${DRY_RUN}" == "true" ]]; then
    echo "${manifest}"
    return 0
  fi

  if ! command -v kubectl >/dev/null 2>&1; then
    echo "Error: kubectl unavailable; HTTPRoute was NOT applied." >&2
    return 1
  fi
  printf '%s\n' "${manifest}" | kubectl apply -f -

  if [[ "${JSON_OUTPUT}" == "true" ]]; then
    cat << EOF
{
  "success": true,
  "route": "$(json_escape "${ROUTE_NAME}")",
  "stableService": "$(json_escape "${STABLE_SVC}")",
  "stableWeight": ${stable_weight},
  "canaryService": "$(json_escape "${CANARY_SVC}")",
  "canaryWeight": ${CANARY_WEIGHT},
  "hostname": "$(json_escape "${route_hostname}")"
}
EOF
    return 0
  fi

  echo "HTTPRoute '${ROUTE_NAME}' successfully deployed with ${stable_weight}% stable / ${CANARY_WEIGHT}% canary."
}

case "${ACTION}" in
  status)
    cmd_status
    ;;
  install-crds)
    cmd_install_crds
    ;;
  deploy-gateway)
    cmd_deploy_gateway
    ;;
  canary|create-canary)
    cmd_canary
    ;;
  list-routes)
    kubectl get httproute -A
    ;;
  *)
    echo "Unknown action: ${ACTION} (expected status|install-crds|deploy-gateway|canary|create-canary|list-routes)" >&2
    exit 1
    ;;
esac
