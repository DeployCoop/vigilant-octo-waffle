#!/usr/bin/env bash
# Create the external registry pull secret if absent. Credentials
# travel via stdin manifest, never argv; an existing secret is
# reported by name/age only, never dumped.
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

NAMESPACE="${THIS_NAMESPACE:-}"
SECRET_NAME="${THIS_EXTERNAL_REGISTRY_SECRET:-}"
REGISTRY_HOST="${THIS_EXTERNAL_REGISTRY_HOST:-}"
REGISTRY_USER="${THIS_EXTERNAL_REGISTRY_USERNAME:-}"
REGISTRY_EMAIL="${THIS_EXTERNAL_REGISTRY_EMAIL:-}"
for var in NAMESPACE SECRET_NAME REGISTRY_HOST REGISTRY_USER; do
  if [[ -z "${!var}" ]]; then
    echo "Error: ${var} (THIS_*) must be set." >&2
    exit 1
  fi
done
if [[ ! "${NAMESPACE}" =~ ^[a-z0-9]([-a-z0-9]*[a-z0-9])?$ || ! "${SECRET_NAME}" =~ ^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$ ]]; then
  echo "Error: namespace/secret name is not valid DNS-1123." >&2
  exit 1
fi
if [[ -z "${THIS_EXTERNAL_REGISTRY_PASSWORD:-}" ]]; then
  echo "Error: THIS_EXTERNAL_REGISTRY_PASSWORD must be set." >&2
  exit 1
fi
if ! command -v kubectl >/dev/null 2>&1 || ! command -v jq >/dev/null 2>&1; then
  echo "Error: kubectl and jq are required; secret NOT created." >&2
  exit 1
fi

if kubectl get secret -n "${NAMESPACE}" "${SECRET_NAME}" >/dev/null 2>&1; then
  created=$(kubectl get secret -n "${NAMESPACE}" "${SECRET_NAME}" \
    -o jsonpath='{.metadata.creationTimestamp}' 2>/dev/null || echo "unknown")
  echo "WARN: secret ${NAMESPACE}/${SECRET_NAME} already exists (created ${created}); leaving it unchanged."
  exit 0
fi

AUTH_B64=$(printf '%s:%s' "${REGISTRY_USER}" "${THIS_EXTERNAL_REGISTRY_PASSWORD}" | base64 | tr -d '\n')
DOCKERCONFIG=$(jq -cn --arg server "${REGISTRY_HOST}" --arg user "${REGISTRY_USER}" \
  --arg pass "${THIS_EXTERNAL_REGISTRY_PASSWORD}" --arg email "${REGISTRY_EMAIL}" \
  --arg auth "${AUTH_B64}" \
  '{auths: {($server): {username: $user, password: $pass, email: $email, auth: $auth}}}')
CFG_B64=$(printf '%s' "${DOCKERCONFIG}" | base64 | tr -d '\n')
jq -n --arg name "${SECRET_NAME}" --arg ns "${NAMESPACE}" --arg cfg "${CFG_B64}" \
  '{apiVersion: "v1", kind: "Secret",
    metadata: {name: $name, namespace: $ns},
    type: "kubernetes.io/dockerconfigjson",
    data: {".dockerconfigjson": $cfg}}' \
  | kubectl apply -f -
echo "Registry secret ${NAMESPACE}/${SECRET_NAME} created."
