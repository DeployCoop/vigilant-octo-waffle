#!/usr/bin/env bash
# Emit Cloudflare zone A records for every host in src/hosts pointing at the
# given IPv4 address(es). Addresses are validated; the target reaches
# awk via -v, never sed program interpolation.
set -euo pipefail
if [[ "${VOW_NO_PATH_PREFIX:-}" != "1" ]]; then
  export PATH="/usr/local/bin:/usr/local/sbin:/usr/bin:/usr/sbin:/bin:/sbin:${PATH}"
fi
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HOSTS_FILE="${VOW_HOSTS_FILE:-${SCRIPT_DIR}/hosts}"

if [[ $# -lt 1 ]]; then
  echo "Usage: $0 1.2.3.4 [1.2.3.5 ...]" >&2
  exit 1
fi
if [[ -z "${THIS_DOMAIN:-}" ]]; then
  echo "Error: THIS_DOMAIN must be set (default.env is not sourced)." >&2
  exit 1
fi
if [[ ! "${THIS_DOMAIN}" =~ ^[A-Za-z0-9]([-A-Za-z0-9.]*[A-Za-z0-9])?$ ]]; then
  echo "Error: THIS_DOMAIN '${THIS_DOMAIN}' is not a valid hostname." >&2
  exit 1
fi
if [[ ! -f "${HOSTS_FILE}" ]]; then
  echo "Error: hosts file not found: ${HOSTS_FILE}" >&2
  exit 1
fi

validate_ipv4() {
  local ip="$1"
  if [[ ! "${ip}" =~ ^([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})$ ]]; then
    echo "Error: '${ip}' is not a valid IPv4 address." >&2
    return 1
  fi
  local octet
  for octet in "${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}" "${BASH_REMATCH[3]}" "${BASH_REMATCH[4]}"; do
    if [[ ${octet} -gt 255 ]]; then
      echo "Error: '${ip}' has an octet above 255." >&2
      return 1
    fi
  done
}

mkblock() {
  local target="$1"
  awk -v target="${target}" -v domain="${THIS_DOMAIN}" '
    NR == 1 { next }
    {
      host = $2
      gsub(/\$\{THIS_DOMAIN\}/, domain, host)
      split(host, parts, ".")
      print parts[1] "\t1\tIN\tA\t" target " ; cf_tags=cf-proxied:false"
    }' "${HOSTS_FILE}"
}

for ip in "$@"; do
  validate_ipv4 "${ip}"
  mkblock "${ip}"
done
