#!/usr/bin/env bash
source src/util.bash
source src/merge2yaml.bash
# --insecure is opt-in only (THIS_ARGOCD_INSECURE=1/true); it used to be
# the default. An explicit ARGOCD_CREATE_APP_EXTRA_ARGS still wins.
: "${ARGOCD_CREATE_APP_EXTRA_ARGS:=}"
if [[ "${THIS_ARGOCD_INSECURE:-}" == "1" || "${THIS_ARGOCD_INSECURE:-}" == "true" ]]; then
  case " ${ARGOCD_CREATE_APP_EXTRA_ARGS} " in
    *" --insecure "*) ;;
    *) ARGOCD_CREATE_APP_EXTRA_ARGS="${ARGOCD_CREATE_APP_EXTRA_ARGS:+${ARGOCD_CREATE_APP_EXTRA_ARGS} }--insecure" ;;
  esac
fi
: "${DEBUG:=false}"

argoRunner () {
  if [[ $# -ne 1 ]]; then
    echo "wrong number of args $#" >&2
    return 1
  fi
  THIS_THING=$1
  # THIS_THING is interpolated into filesystem paths; reject traversal.
  if [[ ! "${THIS_THING}" =~ ^[A-Za-z0-9._-]+$ || "${THIS_THING}" == *".."* ]]; then
    echo "ERROR: invalid THIS_THING '${THIS_THING}'" >&2
    return 1
  fi
  ARGORUNNER_TMP=$(mktemp -d --suffix .tmp.d)
  ARGORUNNER_ENVSUBST=${ARGORUNNER_TMP}/envsubst.sh
  ARGORUNNR_INSTALL_TMP=${ARGORUNNER_TMP}/argorunnr.yaml
  trap 'rm -rf -- "${ARGORUNNER_TMP}"' EXIT
  this_cwd=$(pwd)
  # Never xtrace while sourcing .env (secret values would be traced).
  set +x
  if [[ -f ./.env ]]; then
    set -a && source ./.env && set +a
  fi
  if [[ "${THIS_ARGOCD_INSECURE:-}" == "1" || "${THIS_ARGOCD_INSECURE:-}" == "true" ]]; then
    case " ${ARGOCD_CREATE_APP_EXTRA_ARGS:-} " in
      *" --insecure "*) ;;
      *) ARGOCD_CREATE_APP_EXTRA_ARGS="${ARGOCD_CREATE_APP_EXTRA_ARGS:+${ARGOCD_CREATE_APP_EXTRA_ARGS} }--insecure" ;;
    esac
  fi
  if [[ "${THIS_CD_RUNNER:-argocd}" == "flux" || "${THIS_CD_RUNNER:-argocd}" == "fluxcd" ]]; then
    fluxRunner "$@"
    return $?
  fi
  if [[ "${VERBOSITY:-10}" =~ ^[0-9]+$ && "${THIS_DEBUG_THRESH:-99}" =~ ^[0-9]+$ \
        && "${VERBOSITY:-10}" -gt "${THIS_DEBUG_THRESH:-99}" ]]; then
    set -x
  fi
  if [[ -f ".argo_overrides/${THIS_THING}/argocd.yaml" ]]; then
    mkdir -p "${ARGORUNNER_TMP}/${THIS_THING}"
    merge2yaml ".argo_overrides/${THIS_THING}/argocd.yaml" "argo/${THIS_THING}/argocd.yaml" > "${ARGORUNNER_TMP}/${THIS_THING}/argocd.yaml"
  else
    cp -a "argo/${THIS_THING}" "${ARGORUNNER_TMP}/"
  fi
  echo '#!/usr/bin/env bash' > "${ARGORUNNER_ENVSUBST}"
  echo 'set -eu' >> "${ARGORUNNER_ENVSUBST}"
  echo 'envsubst \' >> "${ARGORUNNER_ENVSUBST}"
  #cat src/default.env|grep -v '^$'|grep -v '^#'|awk '{print $2}'|sed 's/"\${\(.*\):=.*/${\1}/'|tr '\n' ' '|sed "s/^/' /"|sed "s/$/'/"| sed 's/$/ \\\n/' >> ${ARGORUNNER_ENVSUBST}
  convert_default_env_to_envsubst >> "${ARGORUNNER_ENVSUBST}"
  # Use the generated ArgoCD manifest as the input to envsubst
  echo "< \"${ARGORUNNER_TMP}/${THIS_THING}/argocd.yaml\" \\" >> "${ARGORUNNER_ENVSUBST}"
  echo "> ${ARGORUNNR_INSTALL_TMP}" >> "${ARGORUNNER_ENVSUBST}"
  #bash ${OPENEBS_ENVSUBST} 
  # envsubst "${ENV_SUBST_EXCLUDES}"
  #   < "${ARGORUNNER_TMP}/${THIS_THING}/argocd.yaml" \
  #   | argocd app create --name "${THIS_THING}" --grpc-web -f -
  #
  #envsubst "${ENV_SUBST_EXCLUDES}"
    #< "${ARGORUNNER_TMP}/${THIS_THING}/argocd.yaml"
  bash "${ARGORUNNER_ENVSUBST}"
  # DEBUG prints resource kinds/names only, never the substituted
  # manifest (it can contain secret values).
  if [[ "${DEBUG:-}" == "1" || "${DEBUG:-}" == "true" ]]; then
    grep -E '^(kind:|  name:)' "${ARGORUNNR_INSTALL_TMP}" || true
  fi
  local rc=0
  # shellcheck disable=SC2086 # ARGOCD_CREATE_APP_EXTRA_ARGS is a word list
  argocd app create \
    --upsert \
    ${ARGOCD_CREATE_APP_EXTRA_ARGS} \
    --name "${THIS_THING}" \
    --loglevel "${THIS_ARGO_LOG_LEVEL:-info}" \
    --grpc-web \
    -f "${ARGORUNNR_INSTALL_TMP}" || rc=$?

  if [[ ${rc} -eq 0 && "${THIS_CD_RUNNER:-argocd}" == "both" ]]; then
    fluxRunner "$@" || rc=$?
  fi

  cd "${this_cwd}"
  return ${rc}
}
