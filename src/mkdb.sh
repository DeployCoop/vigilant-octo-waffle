#!/usr/bin/env bash
# Create a Postgres database + user in the cluster Postgres pod.
# Identifiers are validated, passwords travel via stdin (never argv
# or a shell command string), and SQL uses psql variable quoting.
# (The previously commented-out embedded credential is scrubbed;
# rotate it if it was ever real.)
set -euo pipefail
if [[ "${VOW_NO_PATH_PREFIX:-}" != "1" ]]; then
  export PATH="/usr/local/bin:/usr/local/sbin:/usr/bin:/usr/sbin:/bin:/sbin:${PATH}"
fi

# .env is parsed for THIS_* keys only, never sourced.
if [[ -f ./.env ]]; then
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
  done < ./.env
fi

if [[ $# -ne 3 ]]; then
  echo "Usage: $0 <database> <user> <password>" >&2
  exit 1
fi
DB_NAME="$1"
DB_USER="$2"
DB_PASSWORD="$3"
for ident in "${DB_NAME}" "${DB_USER}"; do
  if [[ ! "${ident}" =~ ^[a-z_][a-z0-9_]*$ ]]; then
    echo "Error: '${ident}' is not a valid Postgres identifier ([a-z_][a-z0-9_]*)." >&2
    exit 1
  fi
done
if [[ -z "${DB_PASSWORD}" ]]; then
  echo "Error: password must not be empty." >&2
  exit 1
fi
NAMESPACE="${THIS_NAMESPACE:-}"
APP_NAME="${THIS_NAME:-}"
SECRETS_NAME="${THIS_SECRETS:-}"
if [[ ! "${NAMESPACE}" =~ ^[a-z0-9]([-a-z0-9]*[a-z0-9])?$ || -z "${APP_NAME}" || -z "${SECRETS_NAME}" ]]; then
  echo "Error: THIS_NAMESPACE, THIS_NAME, and THIS_SECRETS must be set." >&2
  exit 1
fi
POD="${MKDB_POD:-${APP_NAME}-postgres-0}"
ADMIN_KEY="${MKDB_ADMIN_SECRET_KEY:-db-admin-pass}"
if ! command -v kubectl >/dev/null 2>&1 || ! command -v jq >/dev/null 2>&1; then
  echo "Error: kubectl and jq are required; database NOT created." >&2
  exit 1
fi

ADMIN_PASSWORD=$(kubectl get secret -n "${NAMESPACE}" "${SECRETS_NAME}" -o json \
  | jq -r --arg k "${ADMIN_KEY}" '.data[$k] // empty' \
  | base64 -d)
if [[ -z "${ADMIN_PASSWORD}" ]]; then
  echo "Error: admin password key '${ADMIN_KEY}' missing in secret ${NAMESPACE}/${SECRETS_NAME}." >&2
  exit 1
fi

# Single-quote doubling for psql \set literals.
sql_literal() {
  local v="$1"
  v=${v//\'/\'\'}
  printf "'%s'" "${v}"
}

{
  printf '%s\n' "${ADMIN_PASSWORD}"
  printf '\\set dbname %s\n' "$(sql_literal "${DB_NAME}")"
  printf '\\set dbuser %s\n' "$(sql_literal "${DB_USER}")"
  printf '\\set dbpass %s\n' "$(sql_literal "${DB_PASSWORD}")"
  cat <<'EOSQL'
CREATE DATABASE :"dbname";
CREATE USER :"dbuser" WITH PASSWORD :'dbpass';
GRANT ALL PRIVILEGES ON DATABASE :"dbname" TO :"dbuser";
\\connect :"dbname"
GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA public TO :"dbuser";
GRANT USAGE, CREATE ON SCHEMA public TO :"dbuser";
ALTER DATABASE :"dbname" SET bytea_output TO 'escape';
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT UPDATE, DELETE, INSERT, SELECT ON TABLES TO :"dbuser";
EOSQL
} | kubectl exec -i -n "${NAMESPACE}" "${POD}" -- sh -c \
    'IFS= read -r PGPASSWORD; export PGPASSWORD; exec psql -U postgres -d postgres -v ON_ERROR_STOP=1'

echo "Database ${DB_NAME} and user ${DB_USER} created."
