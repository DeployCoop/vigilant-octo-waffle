#!/usr/bin/env bash
# Secret files must never be group/world-readable, including files
# created by heredoc redirection below.
umask 077
source src/sourceror.bash
mkdir -p ./.secrets
chmod 700 ./.secrets

if [[ -z "${SECRET_FILE:-}" ]]; then
  echo "ERROR: SECRET_FILE is not set" >&2; exit 1
fi

if [[ "${1:-}" != '--force' ]]; then
  # Check BOTH files: skip only if every enabled file already exists;
  # a partial set refuses instead of overwriting existing secrets.
  if [[ "${THIS_ENABLE_PLAIN_SECRETS_FILE:-}" == 'true' ]]; then
    phile_checkr "${SECRET_FILE}" "${KEY_FILE}"
  else
    phile_checkr "${SECRET_FILE}"
  fi
else
  echo "WARN: --force regenerates ALL passwords; existing secret files" >&2
  echo "      will be backed up first and anything using the old" >&2
  echo "      passwords will break until redeployed." >&2
  _backup_ts="$(date +%Y%m%d%H%M%S)"
  for _f in "${SECRET_FILE}" "${KEY_FILE:-}"; do
    if [[ -n "${_f}" && -f "${_f}" ]]; then
      cp -p "${_f}" "${_f}.bak.${_backup_ts}"
      chmod 600 "${_f}.bak.${_backup_ts}"
      echo "Backed up ${_f} to ${_f}.bak.${_backup_ts}" >&2
    fi
  done
fi

main () {
# make the headers
cat << EOF > "${SECRET_FILE}"
apiVersion: v1
kind: Secret
metadata:
  name: ${THIS_SECRETS}
  namespace: ${THIS_NAME}
type: Opaque
data:
EOF
if [[ "${THIS_ENABLE_PLAIN_SECRETS_FILE:-}" == 'true' ]]; then
cat << EOF > "${KEY_FILE}"
apiVersion: v1
kind: Secret
metadata:
  name: ${THIS_SECRETS}
  namespace: ${THIS_NAME}
type: Opaque
stringData:
EOF
fi
# munge the date
munger "argocdadmin-password:" "31" "tr"
munger "collabora-username:" "collabadmin"
munger "collabora-password:" 
munger "db-admin-pass:" 
munger "nc-db-password:" 
munger "nc-db-hostname:" "${THIS_NAME}-postgres:5432"
munger "nc-db-name:" "${THIS_NAME}ncdb"
munger "nc-db-username:" "${THIS_NAME}nc"
munger "nextcloud-username:" "ncadmin"
munger "nextcloud-password:" 
munger "nextcloud-token:" 
munger "op-db-password:" 
munger "airflow-db-password:" 
munger "redis-pass:" 
munger "replicationUserPassword:"
munger "smtp-username:" "mailadmin@${THIS_NAME}.com"
munger "smtp-password:" 
munger "smtp-host:" "mail.${THIS_NAME}.com"
munger "HARBOR_ADMIN_PASSWORD:" "12" "openssl"
munger "OPENSEARCH_INITIAL_ADMIN_PASSWORD:" "23" "tr"
}

time main "$@"
chmod 600 "${SECRET_FILE}"
if [[ "${THIS_ENABLE_PLAIN_SECRETS_FILE:-}" == 'true' && -f "${KEY_FILE}" ]]; then
  chmod 600 "${KEY_FILE}"
fi
