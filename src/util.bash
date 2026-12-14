#!/bin/bash
# src/util.bash
# Utility functions for deployment scripts

# Default number of parallel jobs if parallel is available
: "${PARALLEL_JOBS:=1}"
: "${DEBUG:='false'}"

# Log an error message and exit
log_error() {
  echo "ERROR: $1" >&2
  exit 1
}

# Log a warning message
log_warn() {
  echo "WARN: $1" >&2
}

# Log a debug message if DEBUG is enabled
log_debug() {
  if [[ "$DEBUG" == "true" ]]; then
    echo "DEBUG: $1" >&2
  fi
}

convert_default_env_to_envsubst () {
  #cat src/default.env|grep -v '^$'|grep -v '^#'|awk '{print $2}'|sed 's/"\${\(.*\):=.*/${\1}/'|tr '\n' ' '|sed "s/^/' /"|sed "s/$/'/"| sed 's/$/ \\\n/'
  grep -v '^$' src/default.env|grep -v '^#'|awk '{print $2}'|sed 's/"\${\(.*\):=.*/${\1}/'|tr '\n' ' '|sed "s/^/' /"|sed "s/$/'/"| sed 's/$/ \\\n/'
}

# Check if a command exists in the system PATH
old_check_cmd() {
  if [[ $# -ne 1 ]]; then
    log_error "Usage: check_cmd <command>"
  fi

  if ! command -v "$1" > /dev/null 2>&1; then
    log_error "'$1' is not installed or not in PATH. Please install it and try again."
  fi
}

# Check if Docker is running by verifying the 'docker' command exists
check_docker() {
  check_cmd docker

  if ! docker info > /dev/null 2>&1; then
    log_debug "Docker is not running. Attempting to start Docker..."
    if ! sudo systemctl start docker 2>/dev/null; then
      log_error "Failed to start Docker. Please start it manually."
    fi
  fi
}


# Run commands in parallel if supported
para_runner () {
: "${PARALLEL_JOBS:=1}"
  if [[ $# -ne 1 ]]; then
    log_error "Usage: para_runner <file>"
  fi
  local target=$1
  if [[ ! -f "$target" ]]; then
    log_error "'${target}' does not exist."
  fi
  if [[ "${VERBOSITY:-10}" =~ ^[0-9]+$ && "${VERBOSITY:-10}" -gt "${THIS_DEBUG_THRESH:-99}" ]] ; then
    check_cmd parallel
    cat "${target}"
  fi
  if [[ "${PARALLEL_JOBS}" -gt "1" ]] ; then
    parallel -j "${PARALLEL_JOBS}" -- < "${target}"
  else
    bash "${target}"
  fi
}

# Initialize Kubernetes resources from a directory
initializer () {
  source src/merge2yaml.bash

  if [[ ! $# -eq 1 ]]; then
    log_error "Usage: $0 <directory>"
  fi

  INITIALIZER_TMP=$(mktemp -d --suffix .tmp.d)
  trap 'rm -rf ${INITIALIZER_TMP}' EXIT
  local base_dir="$(basename "$1")"
  local init_dir="${INITIALIZER_TMP}/${base_dir}"
  if [[ -d ".init_overrides/${base_dir}" ]]; then
    mkdir "${init_dir}"
    these_files=()
    mapfile -t these_files < <(find ".init_overrides/${base_dir}" -regex '.*.ya?ml' | sort)
    for f in "${these_files[@]}"; do
      base_name=$(basename "${f}")
      echo "merging ${f}"
      if [[ -f "init/${base_dir}/${base_name}" ]]; then
        if [[ "${DEBUG:-}" == "1" || "${DEBUG:-}" == "true" ]]; then
          # kinds/names only: merged manifest may contain secret values
          merge2yaml "${f}" "init/${base_dir}/${base_name}" | grep -E '^(kind:|  name:)' || true
        fi
        merge2yaml "${f}" "init/${base_dir}/${base_name}" > "${init_dir}/${base_name}"
      else
        cp -av "${f}" "${init_dir}/${base_name}"
      fi
    done
  else
    cp -av "$1" "${INITIALIZER_TMP}/"
  fi

  if [[ ! -d "${init_dir}" ]]; then
    log_error "'${init_dir}' is not a valid directory."
  fi

  these_files=()
  mapfile -t these_files < <(find "${init_dir}" -regex '.*.ya?ml' | sort)
  for f in "${these_files[@]}"; do
    echo "subbing ${f}"
    if [[ "${DEBUG:-}" == "1" || "${DEBUG:-}" == "true" ]]; then
      # kinds/names only: substituted manifest may contain secret values.
      # NOTE: envsubst here is unrestricted (substitutes every $VAR);
      # restricting it needs a manifest-by-manifest audit of which
      # variables beyond default.env are relied on.
      envsubst < "${f}" | grep -E '^(kind:|  name:)' || true
    fi
    envsubst < "${f}" | kubectl apply -f -
  done
}

# phile_checkr <file>...: exit 0 (skip generation) only if EVERY file
# exists. If some exist and others are missing, refuse (exit 1) rather
# than regenerating over the existing secret file; use --force to
# regenerate deliberately. If none exist, return 0 and generation proceeds.
phile_checkr () {
  if [[ $# -eq 0 ]]; then
    echo "Wrong number of args! $#" >&2
    echo "usage: phile_checkr file_to_check..." >&2
    exit 1
  fi
  local existing=() missing=() f
  for f in "$@"; do
    if [[ -f "${f}" ]]; then existing+=("${f}"); else missing+=("${f}"); fi
  done
  if [[ ${#missing[@]} -eq 0 ]]; then
    echo "${existing[*]} exists, leaving untouched"; exit 0
  fi
  if [[ ${#existing[@]} -gt 0 ]]; then
    echo "ERROR: ${existing[*]} exists but ${missing[*]} is missing;" >&2
    echo "refusing to regenerate over existing secrets (use --force to override)." >&2
    exit 1
  fi
  return 0
}

liner () {
  printf '  %s %s\n' "$1" "$2" >> "${SECRET_FILE}"
  if [[ "${THIS_ENABLE_PLAIN_SECRETS_FILE:-}" == 'true' ]]; then
    printf '  %s %s\n' "$1" "$3" >> "${KEY_FILE}"
  fi
}

munger () {
  # Secrets pass through here; never let xtrace expand them to stderr.
  local _munger_xtrace=0
  local SECRET=""
  case "$-" in *x*) _munger_xtrace=1; set +x ;; esac
  if [[ $# -eq 0 ]]; then
      echo 'ERROR: no args!' >&2; exit 1
  fi
  local KEY_NAME="$1"
  if [[ $# -eq 2 ]]; then
    SECRET="$2"
  elif [[ $# -eq 3 ]]; then
    local PASS_LENGTH="$2"
    local RANDO_METHOD="$3"
    if [[ ! "${PASS_LENGTH}" =~ ^[0-9]+$ ]]; then
      echo 'ERROR: password length must be numeric!' >&2; exit 1
    fi
    if [[ ${RANDO_METHOD} == 'tr' ]]; then
      check_cmd tr
      SECRET=$(< /dev/random tr -dc _A-Z-a-z-0-9 | head -c"${PASS_LENGTH}")
    elif [[ ${RANDO_METHOD} == 'pwgen' ]]; then
      SECRET=pwgen "${PASS_LENGTH}" 1
    elif [[ ${RANDO_METHOD} == 'openssl' ]]; then
      check_cmd openssl
      SECRET=$(openssl rand -base64 "${PASS_LENGTH}")
    else
      echo 'ERROR: unrecognized method!'; exit 1
    fi
  else
    local PASS_LENGTH='23'
    SECRET=$(pwgen "${PASS_LENGTH}" 1)
  fi
  local based
  based=$(printf '%s' "${SECRET}" | base64 -w0)
  liner "${KEY_NAME}" "${based}" "${SECRET}"
  if [[ ${_munger_xtrace} -eq 1 ]]; then set -x; fi
}

sorterrr () {
  if [[ ! $# -eq 1 ]]; then
    echo "wrong args $#"
    exit 1
  fi
  local file_to_sort="$1"
  SORTERRR_TMP=$(mktemp)
  trap 'rm -rf -- "${SORTERRR_TMP}"' EXIT
  sort "${file_to_sort}" > "${SORTERRR_TMP}"
  cat "${SORTERRR_TMP}" > "${file_to_sort}"
  echo "${SORTERRR_TMP}"
}

linerrr () {
  if [[ ! $# -eq 2 ]]; then
    echo "wrong args $#"
    echo "useage:"
    echo "$0 line_to_add file_to_add_to"
    exit 1
  fi
  line_to_add=$1
  file_to_add_to=$2
  if ! grep -q "$line_to_add" "${file_to_add_to}"; then
    touched=1
    echo "$line_to_add" | sudo tee -a "${file_to_add_to}" > /dev/null
    echo "$line_to_add added to ${file_to_add_to}"
  else
    if [[ "$DEBUG" == "true" ]]; then
      echo "$line_to_add already exists in ${file_to_add_to}"
    fi
  fi
}

# Secret values are written to 0600 files in a 0700 temp dir and passed
# with --from-file, so they never appear in kubectl's argv (ps/proc).
key_maker () {
  local _xtrace=0
  case "$-" in *x*) _xtrace=1; set +x ;; esac
  if [[ $# -ne 3 ]]; then
    echo "usage: key_maker <name> <access-key> <secret-key>" >&2
    return 1
  fi
  local secret_name="$1" access_key="$2" secret_key="$3"
  local tmp rc=0
  tmp=$(mktemp -d --suffix .tmp.d) || return 1
  chmod 700 "${tmp}"
  printf '%s' "${access_key}" > "${tmp}/accessKey"
  printf '%s' "${secret_key}" > "${tmp}/secretKey"
  chmod 600 "${tmp}/accessKey" "${tmp}/secretKey"
  kubectl create secret generic \
    "${secret_name}" \
    -n "${THIS_NAMESPACE}" \
    --from-file=accessKey="${tmp}/accessKey" \
    --from-file=secretKey="${tmp}/secretKey" || rc=$?
  rm -rf -- "${tmp}"
  if [[ ${_xtrace} -eq 1 ]]; then set -x; fi
  return ${rc}
}

secret_maker () {
  local _xtrace=0
  case "$-" in *x*) _xtrace=1; set +x ;; esac
  if [[ $# -ne 3 ]]; then
    echo "usage: secret_maker <name> <username> <password>" >&2
    return 1
  fi
  local secret_name="$1" secret_user="$2" secret_pass="$3"
  local tmp rc=0
  tmp=$(mktemp -d --suffix .tmp.d) || return 1
  chmod 700 "${tmp}"
  printf '%s' "${secret_user}" > "${tmp}/username"
  printf '%s' "${secret_pass}" > "${tmp}/password"
  chmod 600 "${tmp}/username" "${tmp}/password"
  kubectl create secret generic \
    "${secret_name}" \
    -n "${THIS_NAMESPACE}" \
    --from-file=username="${tmp}/username" \
    --from-file=password="${tmp}/password" || rc=$?
  rm -rf -- "${tmp}"
  if [[ ${_xtrace} -eq 1 ]]; then set -x; fi
  return ${rc}
}

secret_getter () {
  if [[ ! $# -eq 3 ]]; then
    echo "wrong args $# $*"
    exit 1
  fi
  local secret_namespace=$1
  local secret_name=$2
  local data_key=$3
  # D12: the key is data, never jq program text. --arg keeps a key
  # like '*' or 'a|b' from selecting other secret values or running
  # arbitrary jq; kubectl args are quoted argv.
  kubectl get secret -n "${secret_namespace}" "${secret_name}" -o json \
    | jq -r --arg k "${data_key}" '.data[$k] // empty' \
    | base64 -d
}
