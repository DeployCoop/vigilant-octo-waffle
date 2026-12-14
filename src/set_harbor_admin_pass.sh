#!/usr/bin/env bash
# Set the Harbor admin password from HARBOR_ADMIN_PASSWORD, or from
# the cluster secret when the env var is absent. The password never
# appears in argv or a shell command string: it reaches
# harbor_pass.py via the environment, and the generated SQL reaches
# psql via stdin.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [[ "${VOW_NO_PATH_PREFIX:-}" != "1" ]]; then
  export PATH="/usr/local/bin:/usr/local/sbin:/usr/bin:/usr/sbin:/bin:/sbin:${PATH}"
fi

NAMESPACE="${THIS_NAMESPACE:-}"
APP_NAME="${THIS_NAME:-}"
if [[ ! "${NAMESPACE}" =~ ^[a-z0-9]([-a-z0-9]*[a-z0-9])?$ ]]; then
  echo "Error: THIS_NAMESPACE must be set to a valid namespace." >&2
  exit 1
fi
if [[ ! "${APP_NAME}" =~ ^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$ ]]; then
  echo "Error: THIS_NAME must be set to a valid app name." >&2
  exit 1
fi
DB_POD="${HARBOR_DB_POD:-goharbor-${APP_NAME}-database-0}"
SECRET_NAME="${HARBOR_SECRET_NAME:-${APP_NAME}-secrets}"
SECRET_KEY="${HARBOR_SECRET_KEY:-harbor-admin-password}"
if [[ ! "${SECRET_NAME}" =~ ^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$ || ! "${SECRET_KEY}" =~ ^[A-Za-z0-9._-]+$ ]]; then
  echo "Error: HARBOR_SECRET_NAME/HARBOR_SECRET_KEY contain invalid characters." >&2
  exit 1
fi

if ! command -v kubectl >/dev/null 2>&1; then
  echo "Error: kubectl unavailable; Harbor admin password NOT changed." >&2
  exit 1
fi

if [[ -z "${HARBOR_ADMIN_PASSWORD:-}" ]]; then
  if ! command -v jq >/dev/null 2>&1; then
    echo "Error: jq required to read the Harbor secret; password NOT changed." >&2
    exit 1
  fi
  HARBOR_ADMIN_PASSWORD=$(kubectl get secret -n "${NAMESPACE}" "${SECRET_NAME}" -o json \
    | jq -r --arg k "${SECRET_KEY}" '.data[$k] // empty' \
    | base64 -d)
  export HARBOR_ADMIN_PASSWORD
fi
if [[ -z "${HARBOR_ADMIN_PASSWORD}" ]]; then
  echo "Error: Harbor admin password is empty (env and secret ${NAMESPACE}/${SECRET_NAME} key ${SECRET_KEY}); NOT changed." >&2
  exit 1
fi

python3 "${SCRIPT_DIR}/harbor_pass.py" \
  | kubectl exec -i -n "${NAMESPACE}" "${DB_POD}" -c database -- \
      psql -d registry -v ON_ERROR_STOP=1

echo "Harbor admin password updated."
