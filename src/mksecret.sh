#!/usr/bin/env bash
# Create a generic secret from name/key, with content read from stdin:
#   printf '%s' "$content" | src/mksecret.sh <secret-name> <key>
# Content travels via stdin manifest (stringData), never argv.
# The legacy 3-arg form (<name> <key> <content>) is still accepted for
# existing callers (src/airflow.sh, src/mariadb-*.sh) but exposes the
# content in this process's argv; migrate those callers to stdin.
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

if [[ $# -eq 2 ]]; then
  SECRET_NAME="$1"
  SECRET_KEY="$2"
  # Read all of stdin verbatim (including any trailing newline).
  IFS= read -r -d '' SECRET_CONTENT || true
elif [[ $# -eq 3 ]]; then
  echo "WARN: passing secret content as argv exposes it in ps/proc;" >&2
  echo "      pipe it on stdin instead: printf '%s' \"\$content\" | $0 <name> <key>" >&2
  SECRET_NAME="$1"
  SECRET_KEY="$2"
  SECRET_CONTENT="$3"
else
  echo "Usage: printf '%s' \"\$content\" | $0 <secret-name> <key>" >&2
  exit 1
fi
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
# Content reaches jq on stdin (-Rs), never as --arg argv.
printf '%s' "${SECRET_CONTENT}" \
  | jq -Rs --arg name "${SECRET_NAME}" --arg ns "${NAMESPACE}" \
      --arg key "${SECRET_KEY}" \
      '{apiVersion: "v1", kind: "Secret",
        metadata: {name: $name, namespace: $ns},
        type: "Opaque", stringData: {($key): .}}' \
  | kubectl apply -f -
echo "Secret ${NAMESPACE}/${SECRET_NAME} created."
