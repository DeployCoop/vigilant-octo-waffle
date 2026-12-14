#!/usr/bin/env bash
# ==============================================================================
# src/k3s_dr_drill.sh - Disaster Recovery "Game Day" Verification
# ==============================================================================
# H3 fail-closed: a drill certifies PASS_GRADE_A only when a real
# snapshot was checksummed AND a real etcdutl sandbox restore of it
# succeeded. Without etcdutl the best grade is PASS_INTEGRITY_ONLY
# (checksum verified, restore untested). No snapshot, an empty
# snapshot, or a failed check is a FAIL certificate and a nonzero
# exit. Nothing is synthesized: no fake snapshot, no hardcoded-key
# crypto probe, no invented latency/DNS/compliance fields.
# ==============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [[ "${VOW_NO_PATH_PREFIX:-}" != "1" ]]; then
  export PATH="/usr/local/bin:/usr/local/sbin:/usr/bin:/usr/sbin:/bin:/sbin:${PATH}"
fi

# default.env is never sourced here: sourcing executes $(...) in
# values. This script needs no values from it.
SNAPSHOT_DIR="${VOW_K3S_SNAPSHOT_DIR:-/var/lib/rancher/k3s/server/db/snapshots}"
DRILL_LOG_DIR="${VOW_DRILL_LOG_DIR:-${SCRIPT_DIR}/../.secrets/dr_drills}"

JSON_OUTPUT=false
DRY_RUN=false
TARGET_SNAPSHOT=""
TARGET_NAMESPACE=""
ACTION="${1:-status}"
shift || true

while [[ $# -gt 0 ]]; do
  case "$1" in
    --json)
      JSON_OUTPUT=true
      shift
      ;;
    --dry-run)
      DRY_RUN=true
      shift
      ;;
    --snapshot|-s)
      if [[ $# -lt 2 ]]; then
        echo "Error: --snapshot requires a value." >&2
        exit 1
      fi
      TARGET_SNAPSHOT="$2"
      shift 2
      ;;
    --namespace|-n)
      if [[ $# -lt 2 ]]; then
        echo "Error: --namespace requires a value." >&2
        exit 1
      fi
      TARGET_NAMESPACE="$2"
      shift 2
      ;;
    -h|--help)
      cat << 'EOF'
Usage: ./src/k3s_dr_drill.sh <action> [options]

Disaster Recovery Game Day drill for K3s etcd snapshots.

Actions:
  status                        Audit last DR drill results and SLA grade
  run                           Checksum a real snapshot and, when etcdutl
                                is available, sandbox-restore it; emit a
                                certificate (FAIL + nonzero exit on any
                                failed check; PASS_GRADE_A only after a
                                real restore)
  history                       List previous DR drill certificates

Options:
      --snapshot <file|name>    Snapshot path, or bare name in the snapshot
                                dir (defaults to most recent)
      --namespace <ns>          Recorded on the certificate; no checks run
                                against it
      --dry-run                 Run read-only checks; never certifies and
                                writes no certificate
      --json                    Structured JSON output
  -h, --help                    Show this help message

Environment:
  VOW_K3S_SNAPSHOT_DIR          Snapshot directory override
  VOW_DRILL_LOG_DIR             Certificate directory override
EOF
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

if [[ -n "${TARGET_NAMESPACE}" && ! "${TARGET_NAMESPACE}" =~ ^[a-z0-9]([-a-z0-9]*[a-z0-9])?$ ]]; then
  echo "Error: namespace '${TARGET_NAMESPACE}' is not a valid DNS-1123 label." >&2
  exit 1
fi

json_escape() {
  local v="$1"
  v=${v//\\/\\\\}
  v=${v//\"/\\\"}
  v=${v//$'\n'/\\n}
  v=${v//$'\r'/\\r}
  v=${v//$'\t'/\\t}
  printf '%s' "${v}"
}

latest_cert_file() {
  local f newest="" newest_mtime=-1 mtime
  [[ -d "${DRILL_LOG_DIR}" ]] || return 0
  for f in "${DRILL_LOG_DIR}"/dr_cert_*.json; do
    [[ -f "${f}" ]] || continue
    mtime=$(stat -c %Y "${f}" 2>/dev/null || echo 0)
    if [[ "${mtime}" -gt "${newest_mtime}" ]]; then
      newest_mtime="${mtime}"
      newest="${f}"
    fi
  done
  printf '%s' "${newest}"
}

cmd_status() {
  local last_drill="never"
  local last_grade="UNTESTED"
  local rto_json="null"
  local snapshots_available=0
  local f

  if [[ -d "${SNAPSHOT_DIR}" ]]; then
    for f in "${SNAPSHOT_DIR}"/*; do
      [[ -f "${f}" ]] && snapshots_available=$((snapshots_available + 1))
    done
  fi

  local certs_json=""
  local cert_count=0
  if [[ -d "${DRILL_LOG_DIR}" ]]; then
    for f in "${DRILL_LOG_DIR}"/dr_cert_*.json; do
      [[ -f "${f}" ]] || continue
      cert_count=$((cert_count + 1))
      [[ -n "${certs_json}" ]] && certs_json+=", "
      certs_json+="\"$(json_escape "$(basename "${f}")")\""
    done
  fi

  local latest_cert
  latest_cert=$(latest_cert_file)
  if [[ -n "${latest_cert}" ]]; then
    last_drill=$(stat -c "%y" "${latest_cert}" 2>/dev/null | cut -d' ' -f1 || echo "unknown")
    last_grade=$(sed -n 's/.*"slaGrade"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "${latest_cert}" | head -n 1)
    # A certificate without a grade line is UNKNOWN, never PASS.
    [[ -n "${last_grade}" ]] || last_grade="UNKNOWN"
    local rto_val
    rto_val=$(sed -n 's/.*"rtoSeconds"[[:space:]]*:[[:space:]]*\([0-9][0-9.]*\).*/\1/p' "${latest_cert}" | head -n 1)
    [[ -n "${rto_val}" ]] && rto_json="${rto_val}"
  fi

  local ready=false
  [[ ${snapshots_available} -gt 0 ]] && ready=true

  if [[ "${JSON_OUTPUT}" == "true" ]]; then
    cat << EOF
{
  "lastDrillDate": "$(json_escape "${last_drill}")",
  "slaGrade": "$(json_escape "${last_grade}")",
  "rtoSeconds": ${rto_json},
  "snapshotsAvailable": ${snapshots_available},
  "certificates": [${certs_json}],
  "totalDrillsExecuted": ${cert_count},
  "readyForDrill": ${ready}
}
EOF
    return 0
  fi

  echo "============================================================"
  echo "Disaster Recovery Game Day Readiness Status"
  echo "============================================================"
  echo "Last Drill Executed    : ${last_drill}"
  echo "DR Compliance Grade    : ${last_grade}"
  echo "Measured RTO (Recovery): ${rto_json} seconds (null = no real restore measured)"
  echo "Snapshots on Disk      : ${snapshots_available}"
  echo "Certificates           : ${cert_count}"
  echo "============================================================"
}

cmd_run() {
  local start_time
  start_time=$(date +%s)
  if [[ "${JSON_OUTPUT}" != "true" ]]; then
    echo "============================================================"
    echo "Initiating Disaster Recovery Game Day Verification Drill"
    echo "============================================================"
  fi

  # 1. Resolve a real snapshot. Never synthesize one.
  local snap_path=""
  local fail_reason=""
  if [[ -n "${TARGET_SNAPSHOT}" ]]; then
    if [[ "${TARGET_SNAPSHOT}" == */* ]]; then
      snap_path="${TARGET_SNAPSHOT}"
    elif [[ "${TARGET_SNAPSHOT}" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]]; then
      snap_path="${SNAPSHOT_DIR}/${TARGET_SNAPSHOT}"
    else
      fail_reason="snapshot name '${TARGET_SNAPSHOT}' is not a bare filename or path"
    fi
  elif [[ -d "${SNAPSHOT_DIR}" ]]; then
    local f mtime newest_mtime=-1
    for f in "${SNAPSHOT_DIR}"/*; do
      [[ -f "${f}" ]] || continue
      mtime=$(stat -c %Y "${f}" 2>/dev/null || echo 0)
      if [[ "${mtime}" -gt "${newest_mtime}" ]]; then
        newest_mtime="${mtime}"
        snap_path="${f}"
      fi
    done
  fi

  local checks=()
  local checksum=""
  local restore_tested=false
  local rpo_json="null"

  if [[ -z "${fail_reason}" && -z "${snap_path}" ]]; then
    fail_reason="no etcd snapshot found in ${SNAPSHOT_DIR}"
  fi
  if [[ -z "${fail_reason}" && ! -f "${snap_path}" ]]; then
    fail_reason="snapshot '${snap_path}' does not exist"
  fi
  if [[ -z "${fail_reason}" && ! -s "${snap_path}" ]]; then
    fail_reason="snapshot '${snap_path}' is empty"
  fi

  if [[ -z "${fail_reason}" ]]; then
    checks+=("snapshot-exists-nonempty")
    if [[ "${JSON_OUTPUT}" != "true" ]]; then
      echo "Step 1: Inspecting target snapshot integrity: ${snap_path}"
    fi
    if command -v sha256sum >/dev/null 2>&1; then
      checksum=$(sha256sum "${snap_path}" 2>/dev/null | awk '{print $1}' || true)
    fi
    if [[ "${checksum}" =~ ^[0-9a-f]{64}$ ]]; then
      checks+=("sha256-checksum")
    else
      fail_reason="sha256 checksum could not be computed for '${snap_path}'"
      checksum=""
    fi
    local snap_mtime now age
    snap_mtime=$(stat -c %Y "${snap_path}" 2>/dev/null || echo 0)
    now=$(date +%s)
    age=$((now - snap_mtime))
    [[ ${age} -lt 0 ]] && age=0
    rpo_json=$(awk -v a="${age}" 'BEGIN {printf "%.2f", a / 3600}')
  fi

  # 2. Real sandbox restore when etcdutl is available. Without it,
  # restore is untested and the grade is capped accordingly.
  if [[ -z "${fail_reason}" && "${DRY_RUN}" != "true" ]]; then
    if command -v etcdutl >/dev/null 2>&1; then
      if [[ "${JSON_OUTPUT}" != "true" ]]; then
        echo "Step 2: Verifying snapshot with etcdutl and sandbox-restoring..."
      fi
      if ! etcdutl snapshot status "${snap_path}" >/dev/null 2>&1; then
        fail_reason="etcdutl snapshot status rejected '${snap_path}'"
      else
        checks+=("etcdutl-snapshot-status")
        local restore_tmp
        restore_tmp=$(mktemp -d)
        if etcdutl snapshot restore "${snap_path}" --data-dir "${restore_tmp}/restored" >/dev/null 2>&1; then
          restore_tested=true
          checks+=("etcdutl-sandbox-restore")
        else
          fail_reason="etcdutl sandbox restore of '${snap_path}' failed"
        fi
        rm -rf "${restore_tmp}"
      fi
    elif [[ "${JSON_OUTPUT}" != "true" ]]; then
      echo "Step 2: etcdutl not available; sandbox restore NOT tested."
    fi
  fi

  local end_time duration
  end_time=$(date +%s)
  duration=$((end_time - start_time))

  local grade
  local rto_json="null"
  if [[ -n "${fail_reason}" ]]; then
    grade="FAIL"
  elif [[ "${restore_tested}" == "true" ]]; then
    grade="PASS_GRADE_A"
    rto_json="${duration}"
  else
    grade="PASS_INTEGRITY_ONLY"
  fi
  if [[ "${DRY_RUN}" == "true" ]]; then
    if [[ "${grade}" == "FAIL" ]]; then
      grade="DRY_RUN_FAIL"
    else
      grade="DRY_RUN_INTEGRITY_ONLY"
    fi
  fi

  local checks_json=""
  local c
  for c in "${checks[@]}"; do
    [[ -n "${checks_json}" ]] && checks_json+=", "
    checks_json+="\"${c}\""
  done

  local cert_id="dr_cert_$(date +%Y%m%d_%H%M%S)"
  local snapshot_json="null"
  [[ -n "${snap_path}" ]] && snapshot_json="\"$(json_escape "${snap_path}")\""
  local checksum_json="null"
  [[ -n "${checksum}" ]] && checksum_json="\"${checksum}\""
  local error_json="null"
  [[ -n "${fail_reason}" ]] && error_json="\"$(json_escape "${fail_reason}")\""
  local compliance=false
  [[ "${grade}" == "PASS_GRADE_A" ]] && compliance=true

  local cert_json
  cert_json=$(cat << EOF
{
  "certificateId": "${cert_id}",
  "timestamp": "$(date -u +'%Y-%m-%dT%H:%M:%SZ')",
  "slaGrade": "${grade}",
  "rtoSeconds": ${rto_json},
  "rpoHours": ${rpo_json},
  "snapshotTested": ${snapshot_json},
  "sha256": ${checksum_json},
  "cryptoIntegrity": false,
  "apiServerLatencyMs": null,
  "dnsResolution": null,
  "complianceVerified": ${compliance},
  "simulated": false,
  "dryRun": ${DRY_RUN},
  "restoreTested": ${restore_tested},
  "drillDurationSeconds": ${duration},
  "targetNamespace": "$(json_escape "${TARGET_NAMESPACE}")",
  "checksPerformed": [${checks_json}],
  "error": ${error_json}
}
EOF
)

  # Dry-run never certifies: no certificate file is written.
  local cert_file=""
  if [[ "${DRY_RUN}" != "true" ]]; then
    mkdir -p "${DRILL_LOG_DIR}"
    cert_file="${DRILL_LOG_DIR}/${cert_id}.json"
    printf '%s\n' "${cert_json}" > "${cert_file}"
  fi

  if [[ "${DRY_RUN}" != "true" && -x "${SCRIPT_DIR}/alert_dispatcher.sh" ]]; then
    local severity="warning" title="DR Game Day Verification: ${grade}"
    [[ "${grade}" == "PASS_GRADE_A" ]] && severity="info"
    [[ "${grade}" == "FAIL" ]] && severity="critical"
    if ! "${SCRIPT_DIR}/alert_dispatcher.sh" send \
        --title "${title}" \
        --message "Grade ${grade}. ${fail_reason:-Restore tested: ${restore_tested}.}" \
        --severity "${severity}" \
        --source "dr-drill" >/dev/null; then
      echo "Warning: alert dispatch failed for DR drill result ${grade}." >&2
    fi
  fi

  if [[ "${JSON_OUTPUT}" == "true" ]]; then
    printf '%s\n' "${cert_json}"
  else
    echo "------------------------------------------------------------"
    echo "DR Game Day Drill Grade : ${grade}"
    echo "Restore tested          : ${restore_tested}"
    echo "Measured RTO            : ${rto_json} seconds (null = no real restore)"
    [[ -n "${fail_reason}" ]] && echo "Failure                 : ${fail_reason}"
    [[ -n "${cert_file}" ]] && echo "Certificate Saved       : ${cert_file}"
    echo "============================================================"
  fi

  if [[ "${grade}" == "FAIL" || "${grade}" == "DRY_RUN_FAIL" ]]; then
    return 1
  fi
  return 0
}

cmd_history() {
  local f
  local files=()
  if [[ -d "${DRILL_LOG_DIR}" ]]; then
    for f in "${DRILL_LOG_DIR}"/dr_cert_*.json; do
      [[ -f "${f}" ]] && files+=("${f}")
    done
  fi
  if [[ "${JSON_OUTPUT}" == "true" ]]; then
    if [[ ${#files[@]} -eq 0 ]]; then
      echo '[]'
      return 0
    fi
    if command -v jq >/dev/null 2>&1; then
      jq -s '.' "${files[@]}"
    else
      printf '[\n'
      local i
      for i in "${!files[@]}"; do
        [[ ${i} -gt 0 ]] && printf ',\n'
        cat "${files[${i}]}"
      done
      printf ']\n'
    fi
    return 0
  fi
  if [[ ${#files[@]} -eq 0 ]]; then
    echo "No previous drill certificates found."
    return 0
  fi
  ls -l "${files[@]}"
}

case "${ACTION}" in
  status)
    cmd_status
    ;;
  run)
    cmd_run
    ;;
  history)
    cmd_history
    ;;
  *)
    echo "Unknown action: ${ACTION} (expected status|run|history)" >&2
    exit 1
    ;;
esac
