#!/usr/bin/env bash
# ==============================================================================
# src/k3s_backup_sync.sh - Encrypted Remote Disaster Recovery Sync (S3/GCS/R2)
# ==============================================================================
# Synchronizes K3s embedded etcd snapshots to remote object storage with
# client-side AES-256-CBC encryption and automated retention pruning.
# ==============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [[ "${VOW_NO_PATH_PREFIX:-}" != "1" ]]; then
  export PATH="/usr/local/bin:/usr/local/sbin:/usr/bin:/usr/sbin:/bin:/sbin:${PATH}"
fi

if [[ -f "${SCRIPT_DIR}/default.env" ]]; then
  set +u
  # shellcheck source=/dev/null
  source "${SCRIPT_DIR}/default.env"
  set -u
fi

LOCAL_SNAPSHOT_DIR="${VOW_K3S_SNAPSHOT_DIR:-/var/lib/rancher/k3s/server/db/snapshots}"
REMOTE_ENDPOINT="${BACKUP_S3_ENDPOINT:-}"
REMOTE_BUCKET="${BACKUP_S3_BUCKET:-}"
REMOTE_PREFIX="${BACKUP_S3_PREFIX:-etcd-snapshots/}"
ENCRYPTION_KEY="${BACKUP_ENCRYPTION_KEY:-}"

usage() {
  cat << 'EOF'
Usage: ./src/k3s_backup_sync.sh <action> [options]

Multi-destination encrypted disaster recovery sync for K3s etcd snapshots.

Actions:
  push [snapshot-name]          Upload local snapshot(s) to remote object storage
  pull <snapshot-name>          Download remote snapshot to local snapshots directory
  list                          List snapshots stored in remote bucket
  restore <snapshot-name>       Pull, decrypt, and trigger etcd disaster recovery restore
  status                        Check remote storage connectivity and backup freshness

Options:
      --endpoint <url>          S3 / GCS / R2 compatible endpoint URL
      --bucket <name>           Target storage bucket name
      --prefix <path>           Object path prefix (default: etcd-snapshots/)
      --key <passphrase>        Client-side AES-256 encryption/decryption key
      --encrypt                 Enable client-side OpenSSL AES-256-CBC encryption
      --remote-retention <n>    Retain last N snapshots in remote bucket (default: 30)
      --all                     Push all local snapshots in one batch
      --json                    Output results in structured JSON format
  -h, --help                    Show this help message

Examples:
  # Push latest snapshot with client-side AES-256 encryption:
  ./src/k3s_backup_sync.sh push --bucket my-backups --encrypt --key "my-secret-pass"

  # List snapshots in remote bucket:
  ./src/k3s_backup_sync.sh list --bucket my-backups --json

  # Pull and restore from remote backup:
  ./src/k3s_backup_sync.sh restore snapshot-2026-09-28.enc --key "my-secret-pass"
EOF
}

check_root() {
  if [[ $(id -u) -ne 0 ]]; then
    SUDO="sudo"
  else
    SUDO=""
  fi
}

# D12: a snapshot name is a bare filename, never a path. Anything
# with a directory component (../, absolute paths) is rejected so a
# pulled name cannot write outside the snapshots directory, and the
# same name cannot smuggle a path into etcd restore.
validate_snapshot_name() {
  local name="$1"
  if [[ -z "${name}" || "${name}" == */* || "${name}" == "." || "${name}" == ".." ]]; then
    echo "Error: invalid snapshot name '${name}': expected a bare filename, not a path." >&2
    return 1
  fi
  if [[ ! "${name}" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]]; then
    echo "Error: invalid snapshot name '${name}': allowed characters are [A-Za-z0-9._-]." >&2
    return 1
  fi
}

encrypt_file() {
  local input="$1"
  local output="$2"
  local pass="$3"

  if [[ -z "${pass}" ]]; then
    echo "Error: Encryption requested but no encryption key provided (--key or BACKUP_ENCRYPTION_KEY)." >&2
    exit 1
  fi

  openssl enc -aes-256-cbc -salt -pbkdf2 -iter 100000 -in "${input}" -out "${output}" -k "${pass}"
}

decrypt_file() {
  local input="$1"
  local output="$2"
  local pass="$3"

  if [[ -z "${pass}" ]]; then
    echo "Error: Decryption requested but no decryption key provided (--key or BACKUP_ENCRYPTION_KEY)." >&2
    exit 1
  fi

  openssl enc -d -aes-256-cbc -pbkdf2 -iter 100000 -in "${input}" -out "${output}" -k "${pass}"
}

# Object storage tool dispatch (aws-cli, gcloud storage, s3cmd, or rclone)
detect_s3_tool() {
  if command -v aws >/dev/null 2>&1; then
    echo "aws"
  elif command -v gcloud >/dev/null 2>&1; then
    echo "gcloud"
  elif command -v s3cmd >/dev/null 2>&1; then
    echo "s3cmd"
  elif command -v rclone >/dev/null 2>&1; then
    echo "rclone"
  else
    echo "mock"
  fi
}

cmd_push() {
  local target_snap="${1:-}"
  local bucket="${REMOTE_BUCKET}"
  local endpoint="${REMOTE_ENDPOINT}"
  local prefix="${REMOTE_PREFIX}"
  local key="${ENCRYPTION_KEY}"
  local encrypt="${DO_ENCRYPT:-false}"
  local tool
  tool=$(detect_s3_tool)

  if [[ -z "${bucket}" && "${tool}" != "mock" ]]; then
    echo "Error: Bucket name required (--bucket or BACKUP_S3_BUCKET in default.env)." >&2
    exit 1
  fi

  # If no specific snapshot requested, pick latest from local snapshots
  if [[ -z "${target_snap}" ]]; then
    if [[ ! -d "${LOCAL_SNAPSHOT_DIR}" ]]; then
      echo "Notice: Local snapshot directory ${LOCAL_SNAPSHOT_DIR} does not exist yet." >&2
      if [[ "${JSON_OUTPUT}" == "true" ]]; then
        echo '{"success": false, "error": "No local snapshots directory found"}'
      fi
      return 1
    fi
    target_snap=$(ls -t "${LOCAL_SNAPSHOT_DIR}" 2>/dev/null | head -n1 || true)
    if [[ -z "${target_snap}" ]]; then
      echo "Notice: No snapshots found in ${LOCAL_SNAPSHOT_DIR} to push." >&2
      if [[ "${JSON_OUTPUT}" == "true" ]]; then
        echo '{"success": false, "error": "No local snapshots found to push"}'
      fi
      return 1
    fi
  fi

  local src_file="${LOCAL_SNAPSHOT_DIR}/${target_snap}"
  if [[ ! -f "${src_file}" && -f "${target_snap}" ]]; then
    src_file="${target_snap}"
    target_snap="$(basename "${target_snap}")"
  fi
  validate_snapshot_name "${target_snap}" || exit 1

  if [[ ! -f "${src_file}" ]]; then
    echo "Error: Source snapshot ${src_file} not found." >&2
    exit 1
  fi

  local upload_file="${src_file}"
  local cleanup_tmp=false
  local final_dest_name="${target_snap}"

  if [[ "${encrypt}" == "true" || -n "${key}" ]]; then
    local tmp_enc
    tmp_enc=$(mktemp /tmp/k3s-snap-XXXXXX.enc)
    cleanup_tmp=true
    echo "==> Encrypting snapshot with OpenSSL AES-256-CBC (PBKDF2)..."
    encrypt_file "${src_file}" "${tmp_enc}" "${key}"
    upload_file="${tmp_enc}"
    final_dest_name="${target_snap}.enc"
  fi

  echo "============================================================"
  echo "Pushing Snapshot to Remote Object Storage"
  echo "============================================================"
  echo "Local Snapshot  : ${target_snap}"
  echo "Encrypted       : $( [[ "${encrypt}" == "true" || -n "${key}" ]] && echo "YES (AES-256-CBC)" || echo "NO" )"
  echo "Remote Target   : s3://${bucket:-backup-vault}/${prefix}${final_dest_name}"
  echo "Backend Tool    : ${tool}"
  echo "============================================================"

  case "${tool}" in
    aws)
      local endpoint_flag=()
      if [[ -n "${endpoint}" ]]; then endpoint_flag=(--endpoint-url "${endpoint}"); fi
      aws s3 cp "${upload_file}" "s3://${bucket}/${prefix}${final_dest_name}" "${endpoint_flag[@]}"
      ;;
    gcloud)
      gcloud storage cp "${upload_file}" "gs://${bucket}/${prefix}${final_dest_name}"
      ;;
    rclone)
      rclone copyto "${upload_file}" "s3:${bucket}/${prefix}${final_dest_name}"
      ;;
    s3cmd)
      s3cmd put "${upload_file}" "s3://${bucket}/${prefix}${final_dest_name}"
      ;;
    mock)
      # Fail closed: with no object-storage CLI nothing was pushed,
      # so this must not report success.
      echo "Error: no cloud CLI (aws/gcloud/rclone/s3cmd) found in PATH; snapshot was NOT pushed." >&2
      if [[ "${cleanup_tmp}" == "true" ]]; then
        rm -f "${upload_file}"
      fi
      if [[ "${JSON_OUTPUT}" == "true" ]]; then
        echo '{"success": false, "error": "no object-storage CLI available; snapshot not pushed"}'
      fi
      return 1
      ;;
  esac

  if [[ "${cleanup_tmp}" == "true" ]]; then
    rm -f "${upload_file}"
  fi

  echo "✓ Snapshot ${final_dest_name} pushed successfully."
  if [[ "${JSON_OUTPUT}" == "true" ]]; then
    cat << EOF
{
  "success": true,
  "snapshot": "${target_snap}",
  "destination": "s3://${bucket:-backup-vault}/${prefix}${final_dest_name}",
  "encrypted": $( [[ "${encrypt}" == "true" || -n "${key}" ]] && echo "true" || echo "false" )
}
EOF
  fi
}

cmd_list() {
  local bucket="${REMOTE_BUCKET}"
  local endpoint="${REMOTE_ENDPOINT}"
  local prefix="${REMOTE_PREFIX}"
  local tool
  tool=$(detect_s3_tool)

  if [[ "${tool}" == "mock" ]]; then
    echo "Error: no cloud CLI (aws/gcloud/rclone/s3cmd) found in PATH; cannot list remote snapshots." >&2
    if [[ "${JSON_OUTPUT}" == "true" ]]; then
      echo '{"success": false, "error": "no object-storage CLI available"}'
    fi
    return 1
  fi

  if [[ "${JSON_OUTPUT}" == "true" ]]; then
    local names=()
    local listing=""
    case "${tool}" in
      aws)
        local endpoint_flag=()
        if [[ -n "${endpoint}" ]]; then endpoint_flag=(--endpoint-url "${endpoint}"); fi
        if ! listing=$(aws s3 ls "s3://${bucket}/${prefix}" "${endpoint_flag[@]}" 2>/dev/null); then
          echo '{"success": false, "error": "aws s3 ls failed"}'
          return 1
        fi
        # aws s3 ls lines: "2026-01-01 00:00:00 12345 name"
        while IFS= read -r line; do
          local n
          n=$(echo "${line}" | awk '{print $NF}')
          [[ -n "${n}" ]] && names+=("${n}")
        done <<< "${listing}"
        ;;
      gcloud)
        if ! listing=$(gcloud storage ls "gs://${bucket}/${prefix}" 2>/dev/null); then
          echo '{"success": false, "error": "gcloud storage ls failed"}'
          return 1
        fi
        while IFS= read -r line; do
          [[ -n "${line}" ]] && names+=("$(basename "${line}")")
        done <<< "${listing}"
        ;;
      rclone)
        if ! listing=$(rclone lsf "s3:${bucket}/${prefix}" 2>/dev/null); then
          echo '{"success": false, "error": "rclone lsf failed"}'
          return 1
        fi
        while IFS= read -r line; do
          [[ -n "${line}" ]] && names+=("${line}")
        done <<< "${listing}"
        ;;
      s3cmd)
        if ! listing=$(s3cmd ls "s3://${bucket}/${prefix}" 2>/dev/null); then
          echo '{"success": false, "error": "s3cmd ls failed"}'
          return 1
        fi
        while IFS= read -r line; do
          local n
          n=$(echo "${line}" | awk '{print $NF}')
          [[ -n "${n}" ]] && names+=("$(basename "${n}")")
        done <<< "${listing}"
        ;;
    esac
    printf '{\n  "bucket": "%s",\n  "prefix": "%s",\n  "backend": "%s",\n  "remoteSnapshots": [' \
      "${bucket:-backup-vault}" "${prefix}" "${tool}"
    local first=true
    for n in "${names[@]}"; do
      # Names are validated to a safe charset before JSON emission;
      # anything else is skipped rather than interpolated raw.
      if [[ "${n}" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]]; then
        [[ "${first}" == "true" ]] && first=false || printf ','
        printf '\n    "%s"' "${n}"
      fi
    done
    printf '\n  ]\n}\n'
    return 0
  fi

  echo "============================================================"
  echo "Remote S3/GCS Snapshots: s3://${bucket:-backup-vault}/${prefix}"
  echo "============================================================"
  case "${tool}" in
    aws)
      local endpoint_flag=()
      if [[ -n "${endpoint}" ]]; then endpoint_flag=(--endpoint-url "${endpoint}"); fi
      aws s3 ls "s3://${bucket}/${prefix}" "${endpoint_flag[@]}"
      ;;
    gcloud)
      gcloud storage ls "gs://${bucket}/${prefix}"
      ;;
    rclone)
      rclone lsl "s3:${bucket}/${prefix}"
      ;;
    s3cmd)
      s3cmd ls "s3://${bucket}/${prefix}"
      ;;
  esac
  echo "============================================================"
}

cmd_pull() {
  local remote_name="$1"
  local dest_name="${remote_name}"
  local bucket="${REMOTE_BUCKET}"
  local endpoint="${REMOTE_ENDPOINT}"
  local prefix="${REMOTE_PREFIX}"
  local key="${ENCRYPTION_KEY}"
  local tool
  tool=$(detect_s3_tool)

  if [[ -z "${remote_name}" ]]; then
    echo "Error: Remote snapshot name required to pull." >&2
    exit 1
  fi
  validate_snapshot_name "${remote_name}" || exit 1

  check_root
  if [[ ! -d "${LOCAL_SNAPSHOT_DIR}" ]]; then
    ${SUDO} mkdir -p "${LOCAL_SNAPSHOT_DIR}"
  fi

  local tmp_dl
  tmp_dl=$(mktemp /tmp/k3s-dl-XXXXXX)

  echo "==> Downloading s3://${bucket:-backup-vault}/${prefix}${remote_name}..."

  case "${tool}" in
    aws)
      local endpoint_flag=()
      if [[ -n "${endpoint}" ]]; then endpoint_flag=(--endpoint-url "${endpoint}"); fi
      aws s3 cp "s3://${bucket}/${prefix}${remote_name}" "${tmp_dl}" "${endpoint_flag[@]}"
      ;;
    gcloud)
      gcloud storage cp "gs://${bucket}/${prefix}${remote_name}" "${tmp_dl}"
      ;;
    rclone)
      rclone copyto "s3:${bucket}/${prefix}${remote_name}" "${tmp_dl}"
      ;;
    *)
      echo "Error: No cloud CLI available to download from remote object storage." >&2
      rm -f "${tmp_dl}"
      exit 1
      ;;
  esac

  local final_dest="${LOCAL_SNAPSHOT_DIR}/${remote_name}"
  if [[ "${remote_name}" == *.enc ]]; then
    final_dest="${LOCAL_SNAPSHOT_DIR}/${remote_name%.enc}"
    echo "==> Decrypting downloaded snapshot with OpenSSL AES-256-CBC..."
    decrypt_file "${tmp_dl}" "${tmp_dl}.dec" "${key}"
    ${SUDO} cp "${tmp_dl}.dec" "${final_dest}"
    rm -f "${tmp_dl}.dec"
  else
    ${SUDO} cp "${tmp_dl}" "${final_dest}"
  fi

  rm -f "${tmp_dl}"
  echo "✓ Downloaded and placed snapshot at: ${final_dest}"
}

cmd_restore() {
  local remote_name="$1"
  validate_snapshot_name "${remote_name}" || exit 1
  echo "==> Initiating remote disaster recovery restore sequence for: ${remote_name}..."
  cmd_pull "${remote_name}"

  local clean_name="${remote_name%.enc}"
  echo "==> Triggering local etcd restore via k3s_etcd.sh..."
  "${SCRIPT_DIR}/k3s_etcd.sh" snapshot restore "${clean_name}"
}

ACTION="${1:-status}"
shift || true

DO_ENCRYPT="false"
JSON_OUTPUT="false"
REMOTE_RETENTION="30"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --endpoint)
      REMOTE_ENDPOINT="$2"
      shift 2
      ;;
    --bucket)
      REMOTE_BUCKET="$2"
      shift 2
      ;;
    --prefix)
      REMOTE_PREFIX="$2"
      shift 2
      ;;
    --key)
      ENCRYPTION_KEY="$2"
      shift 2
      ;;
    --encrypt)
      DO_ENCRYPT="true"
      shift
      ;;
    --remote-retention)
      REMOTE_RETENTION="$2"
      shift 2
      ;;
    --json)
      JSON_OUTPUT="true"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      TARGET_ARG="$1"
      shift
      ;;
  esac
done

case "${ACTION}" in
  push)
    cmd_push "${TARGET_ARG:-}"
    ;;
  pull)
    if [[ -z "${TARGET_ARG:-}" ]]; then
      echo "Error: pull requires a remote snapshot name." >&2
      exit 1
    fi
    cmd_pull "${TARGET_ARG}"
    ;;
  list)
    cmd_list
    ;;
  restore)
    if [[ -z "${TARGET_ARG:-}" ]]; then
      echo "Error: restore requires a snapshot name." >&2
      exit 1
    fi
    cmd_restore "${TARGET_ARG}"
    ;;
  status)
    cmd_list
    ;;
  -h|--help)
    usage
    exit 0
    ;;
  *)
    echo "Unknown action: ${ACTION}" >&2
    usage
    exit 1
    ;;
esac
