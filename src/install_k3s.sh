#!/usr/bin/env bash
# ==============================================================================
# src/install_k3s.sh - Primary K3s server bootstrap + join-script generation
# ==============================================================================
# Fail-closed (Batch D12/M9): writes are anchored to the project root
# (never the caller's CWD), every value written into a generated
# script is %q-quoted, env-sourced values are validated before they
# reach INSTALL_K3S_EXEC, and a missing/empty node token aborts
# instead of printing success with empty join scripts.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
SECRETS_DIR="${PROJECT_ROOT}/.secrets"
SERVER_URL_FILE="${PROJECT_ROOT}/server_url"
TOKEN_FILE="${VOW_K3S_TOKEN_FILE:-/var/lib/rancher/k3s/server/node-token}"

mkdir -p "${SECRETS_DIR}"
chmod 700 "${SECRETS_DIR}"

valid_host() {
  [[ "$1" =~ ^[A-Za-z0-9][A-Za-z0-9.-]*$ ]]
}
valid_ipv4() {
  [[ "$1" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]]
}

# Safe IP resolution with multiple fallbacks
# 1. Prefer existing server_url if configured
if [[ -z "${THIS_IP:-}" && -f "${SERVER_URL_FILE}" && -s "${SERVER_URL_FILE}" ]]; then
  SERVER_URL_RAW=$(tr -d '[:space:]' < "${SERVER_URL_FILE}")
  SERVER_HOST=$(echo "${SERVER_URL_RAW}" | sed -E 's|^https?://||; s|:[0-9]+$||; s|/.*$||')
  if [[ -n "${SERVER_HOST}" ]] && valid_host "${SERVER_HOST}"; then
    THIS_IP="${SERVER_HOST}"
  fi
fi

# 2. Local routable IP fallback, then WAN IP
if [[ -z "${THIS_IP:-}" ]]; then
  THIS_IP=$(ip route get 1.1.1.1 2>/dev/null | awk '{for (i=1; i<=NF; i++) if ($i == "src") {print $(i+1); exit}}' || true)
fi
if [[ -z "${THIS_IP:-}" ]]; then
  THIS_IP=$(hostname -I 2>/dev/null | awk '{print $1}' || true)
fi
if [[ -z "${THIS_IP:-}" ]]; then
  THIS_IP=$(curl -s --connect-timeout 2 icanhazip.com 2>/dev/null || echo "127.0.0.1")
fi
THIS_IP=$(echo "${THIS_IP}" | tr -d '[:space:]')
if ! valid_host "${THIS_IP}"; then
  echo "Error: could not determine a valid server IP/hostname (got '${THIS_IP}'). Set THIS_IP explicitly." >&2
  exit 1
fi

# 3. Detect WAN IP for optional extra TLS SAN (validated IPv4 only;
# anything else from the echo service is ignored, never interpolated)
EXTRA_SAN=""
WAN_IP=$(curl -s --connect-timeout 2 icanhazip.com 2>/dev/null | tr -d '[:space:]' || true)
if [[ -n "${WAN_IP}" && "${WAN_IP}" != "${THIS_IP}" ]] && valid_ipv4 "${WAN_IP}"; then
  EXTRA_SAN="--tls-san ${WAN_IP}"
fi

if [[ -f "${SERVER_URL_FILE}" && -s "${SERVER_URL_FILE}" ]]; then
  SAVED_URL=$(tr -d '[:space:]' < "${SERVER_URL_FILE}")
  SAVED_URL="${SAVED_URL%/}"
  if [[ ! "${SAVED_URL}" =~ ^https?:// ]]; then
    SAVED_URL="https://${SAVED_URL}"
  fi
  if [[ ! "${SAVED_URL}" =~ :[0-9]+$ ]]; then
    SAVED_URL="${SAVED_URL}:6443"
  fi
  FINAL_SERVER_URL="${SAVED_URL}"
else
  FINAL_SERVER_URL="https://${THIS_IP}:6443"
fi
if [[ ! "${FINAL_SERVER_URL}" =~ ^https?://[A-Za-z0-9][A-Za-z0-9.-]*(:[0-9]+)?$ ]]; then
  echo "Error: resolved server URL '${FINAL_SERVER_URL}' is not a valid https://host[:port] URL." >&2
  exit 1
fi
printf '%s\n' "${FINAL_SERVER_URL}" > "${SERVER_URL_FILE}"

: "${FLANNEL_BACKEND:=wireguard-native}"
case "${FLANNEL_BACKEND}" in
  none|vxlan|ipsec|host-gw|wireguard-native) ;;
  *)
    echo "Error: FLANNEL_BACKEND '${FLANNEL_BACKEND}' is not a known flannel backend." >&2
    exit 1
    ;;
esac
: "${THIS_K3S_HA_VIP:=}"
if [[ -n "${THIS_K3S_HA_VIP}" ]]; then
  if ! valid_host "${THIS_K3S_HA_VIP}"; then
    echo "Error: THIS_K3S_HA_VIP '${THIS_K3S_HA_VIP}' is not a valid IP/hostname." >&2
    exit 1
  fi
  EXTRA_SAN="${EXTRA_SAN} --tls-san ${THIS_K3S_HA_VIP}"
fi

: "${ETCD_SNAPSHOT_CRON:=0 */4 * * *}"
: "${ETCD_SNAPSHOT_RETENTION:=14}"
if [[ ! "${ETCD_SNAPSHOT_CRON}" =~ ^[0-9*/,\ -]+$ ]]; then
  echo "Error: ETCD_SNAPSHOT_CRON '${ETCD_SNAPSHOT_CRON}' contains characters outside a cron expression." >&2
  exit 1
fi
if [[ ! "${ETCD_SNAPSHOT_RETENTION}" =~ ^[0-9]+$ ]]; then
  echo "Error: ETCD_SNAPSHOT_RETENTION '${ETCD_SNAPSHOT_RETENTION}' is not a number." >&2
  exit 1
fi
ETCD_FLAGS="--etcd-snapshot-schedule-cron=${ETCD_SNAPSHOT_CRON} --etcd-snapshot-retention=${ETCD_SNAPSHOT_RETENTION}"

: "${INSTALL_K3S_EXEC_COMMON:=server --tls-san $THIS_IP ${EXTRA_SAN} --flannel-backend=${FLANNEL_BACKEND} --embedded-registry --disable=traefik --secrets-encryption ${ETCD_FLAGS}}"

# Alpine: parse ID= without sourcing (never eval) os-release.
OS_RELEASE_FILE="${VOW_OS_RELEASE_FILE:-/etc/os-release}"
if [[ -f "${OS_RELEASE_FILE}" ]]; then
  OS_ID=$(sed -n 's/^ID=//p' "${OS_RELEASE_FILE}" | head -n 1 | tr -d '"')
  if [[ "${OS_ID}" == "alpine" ]]; then
    export INSTALL_K3S_SKIP_DOWNLOAD=true
  fi
fi

# run the cluster init
export INSTALL_K3S_EXEC="${INSTALL_K3S_EXEC_COMMON} --cluster-init"
curl -sfL https://get.k3s.io | sh -s -

# grab the token; a missing/empty token means the install did not
# produce a joinable server — fail instead of writing empty join
# scripts under a success banner.
SECRET=""
if [[ -f "${TOKEN_FILE}" ]]; then
  SECRET=$(cat "${TOKEN_FILE}")
fi
if [[ -z "${SECRET}" ]]; then
  echo "Error: node token ${TOKEN_FILE} is missing or empty; K3s did not initialize a joinable server." >&2
  echo "Join scripts were NOT written." >&2
  exit 1
fi

printf '%s\n' "${SECRET}" > "${SECRETS_DIR}/k3s_token"
chmod 600 "${SECRETS_DIR}/k3s_token"

# Every generated export is %q-quoted so token/URL/exec values can
# never break out of the assignment when the script is sourced/run.
{
  printf 'export K3S_TOKEN=%q\n' "${SECRET}"
  printf 'export K3S_URL=%q\n' "${FINAL_SERVER_URL}"
  printf 'export INSTALL_K3S_EXEC=%q\n' "${INSTALL_K3S_EXEC_COMMON}"
} > "${SECRETS_DIR}/k3s_env"
chmod 600 "${SECRETS_DIR}/k3s_env"

# 1. Legacy init node script
THIS_FILE="${SECRETS_DIR}/k3s_init_node.sh"
{
  echo '#!/usr/bin/env bash'
  cat <<'GENEOF'
export THIS_IP=$(ip route get 1.1.1.1 2>/dev/null | awk '{for (i=1; i<=NF; i++) if ($i == "src") {print $(i+1); exit}}' || hostname -I 2>/dev/null | awk '{print $1}' || curl -s --connect-timeout 2 icanhazip.com 2>/dev/null || echo '127.0.0.1')
GENEOF
  printf 'export K3S_TOKEN=%q\n' "${SECRET}"
  printf 'export K3S_URL=%q\n' "${FINAL_SERVER_URL}"
  printf 'export INSTALL_K3S_EXEC=%q\n' "${INSTALL_K3S_EXEC_COMMON}"
  echo "curl -sfL https://get.k3s.io | sh -s -"
} > "${THIS_FILE}"
chmod 700 "${THIS_FILE}"

# 2. Worker node join script (k3s agent)
AGENT_FILE="${SECRETS_DIR}/k3s_join_agent.sh"
{
  echo '#!/usr/bin/env bash'
  echo '# K3s Worker Node Join Script'
  echo 'set -euo pipefail'
  printf 'export K3S_URL=%q\n' "${FINAL_SERVER_URL}"
  printf 'export K3S_TOKEN=%q\n' "${SECRET}"
  echo 'echo "==> Joining K3s cluster at ${K3S_URL} as worker node..."'
  echo 'curl -sfL https://get.k3s.io | sh -s - agent "$@"'
} > "${AGENT_FILE}"
chmod 700 "${AGENT_FILE}"

# 3. Additional control plane join script (k3s server HA)
SERVER_FILE="${SECRETS_DIR}/k3s_join_server.sh"
{
  echo '#!/usr/bin/env bash'
  echo '# K3s HA Control-Plane Node Join Script'
  echo 'set -euo pipefail'
  cat <<'GENEOF'
export THIS_LOCAL_IP=$(ip route get 1.1.1.1 2>/dev/null | awk '{for (i=1; i<=NF; i++) if ($i == "src") {print $(i+1); exit}}' || hostname -I 2>/dev/null | awk '{print $1}' || curl -s --connect-timeout 2 icanhazip.com 2>/dev/null || echo '127.0.0.1')
GENEOF
  printf 'export K3S_URL=%q\n' "${FINAL_SERVER_URL}"
  printf 'export K3S_TOKEN=%q\n' "${SECRET}"
  printf 'export INSTALL_K3S_EXEC="server --tls-san ${THIS_LOCAL_IP} --flannel-backend=%s --embedded-registry --disable=traefik --secrets-encryption"\n' "${FLANNEL_BACKEND}"
  echo 'echo "==> Joining K3s cluster at ${K3S_URL} as additional control-plane server..."'
  echo 'curl -sfL https://get.k3s.io | sh -s - "$@"'
} > "${SERVER_FILE}"
chmod 700 "${SERVER_FILE}"

echo "============================================================"
echo "K3s Primary Server Initialized Successfully!"
echo "Server Endpoint : ${FINAL_SERVER_URL}"
echo "Join Token Saved: ${SECRETS_DIR}/k3s_token"
echo ""
echo "To join worker nodes, run:"
echo "  ./src/k3s_add_node.sh --role agent"
echo "  or copy and execute ${SECRETS_DIR}/k3s_join_agent.sh on worker nodes"
echo ""
echo "To join additional control-plane (HA server) nodes, run:"
echo "  ./src/k3s_add_node.sh --role server"
echo "  or copy and execute ${SECRETS_DIR}/k3s_join_server.sh on server nodes"
echo "============================================================"
