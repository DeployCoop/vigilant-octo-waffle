#!/usr/bin/env bash
# Create a generic secret from name/key/content. Content travels via
# stdin manifest (stringData), never --from-literal argv.
set -euo pipefail
if [[ "${VOW_NO_PATH_PREFIX:-}" != "1" ]]; then
  export PATH="/usr/local/bin:/usr/local/sbin:/usr/bin:/usr/sbin:/bin:/sbin:${PATH}"
fi

# .env is parsed for THIS_* keys only, never sourced (sourcing
# executes $(...) in values). Real environment wins.
load_this_env() {
  local file="./.env" line key val
  [[ -f "${file}" ]] || return 0
  while IFS= read -r line || [[ -n "${line}" ]]; do
    line="${line#export }"
    if [[ "${line}" =~ ^(THIS_[A-Z0-9_]+)=(.*)$ && -z "${!BASH_REMATCH[1]:-}" ]]; then
      key="${BASH_REMATCH[1]}"
      val="${BASH_REMATCH[2]}"
      val="${val%\"}"
      val="${val#\"}"
      printf -v "${key}" '%s' "${val}"
      export "${key?}"
    fi
  done < "${file}"
}
load_this_env

if [[ $# -ne 3 ]]; then
  echo "Usage: $0 <secret-name> <key> <content>" >&2
  exit 1
fi
SECRET_NAME="$1"
SECRET_KEY="$2"
SECRET_CONTENT="$3"
NAMESPACE="${THIS_NAMESPACE:-}"
if [[ ! "${SECRET_NAME}" =~ ^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$ ]]; then
  echo "Error: secret name '${SECRET_NAME}' is not valid DNS-1123." >&2
  exit 1
fi
if [[ ! "${SECRET_KEY}" =~ ^[-._a-zA-Z0-9]+$ ]]; then
  echo "Error: secret key '${SECRET_KEY}' contains invalid characters." >&2
  exit 1
fi
if [[ ! "${NAMESPACE}" =~ ^[a-z0-9]([-a-z0-9]*[a-z0-9])?$ ]]; then
  echo "Error: THIS_NAMESPACE must be set to a valid namespace." >&2
  exit 1
fi
if ! command -v kubectl >/dev/null 2>&1 || ! command -v jq >/dev/null 2>&1; then
  echo "Error: kubectl and jq are required; secret NOT created." >&2
  exit 1
fi
jq -n --arg name "${SECRET_NAME}" --arg ns "${NAMESPACE}" \
  --arg key "${SECRET_KEY}" --arg content "${SECRET_CONTENT}" \
  '{apiVersion: "v1", kind: "Secret",
    metadata: {name: $name, namespace: $ns},
    type: "Opaque", stringData: {($key): $content}}' \
  | kubectl apply -f -
echo "Secret ${NAMESPACE}/${SECRET_NAME} created."
