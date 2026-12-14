#!/usr/bin/env bash
# ==============================================================================
# src/k3s_healer.sh - Autonomous Self-Healing Watchdog & Runbooks-as-Code
# ==============================================================================
# Continuously audits cluster conditions (DiskPressure, CertExpiry, CrashLoops,
# StorageCapacity) and automatically executes safe remediation runbooks.
# ==============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [[ "${VOW_NO_PATH_PREFIX:-}" != "1" ]]; then
  export PATH="/usr/local/bin:/usr/local/sbin:/usr/bin:/usr/sbin:/bin:/sbin:${PATH}"
fi

# default.env is never sourced: sourcing executes $(...) in values.
CRASHLOOP_MIN_RESTARTS="${VOW_HEALER_CRASHLOOP_MIN_RESTARTS:-5}"

JSON_OUTPUT=false
DRY_RUN=false
AUTO_ALERT=true
SPECIFIED_RUNBOOK=""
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
    --no-alert)
      AUTO_ALERT=false
      shift
      ;;
    --runbook)
      if [[ $# -lt 2 ]]; then
        echo "Error: --runbook requires a value." >&2
        exit 1
      fi
      SPECIFIED_RUNBOOK="$2"
      shift 2
      ;;
    --runbook=*)
      SPECIFIED_RUNBOOK="${1#*=}"
      shift
      ;;
    -h|--help)
      cat << 'EOF'
Usage: ./src/k3s_healer.sh <action> [options]

Autonomous cluster self-healing watchdog with runbooks-as-code for K3s.

Actions:
  status                        Audit active cluster pressure conditions and healer readiness
  scan                          Scan nodes and pods for degradations and required runbooks
  heal                          Execute remediation runbooks for all detected issues
  daemon                        Run continuous watchdog loop (default: every 60s)

Options:
      --dry-run                 Simulate runbook remediation without modifying system
      --no-alert                Suppress automated webhook notification on remediation
      --json                    Output status and incident reports in structured JSON
  -h, --help                    Show this help message

Examples:
  ./src/k3s_healer.sh status --json
  ./src/k3s_healer.sh scan --json
  ./src/k3s_healer.sh heal --dry-run
  ./src/k3s_healer.sh heal
EOF
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

if [[ ! "${CRASHLOOP_MIN_RESTARTS}" =~ ^[0-9]+$ ]]; then
  echo "Error: VOW_HEALER_CRASHLOOP_MIN_RESTARTS must be a non-negative integer." >&2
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

check_root() {
  if [[ $(id -u) -ne 0 ]]; then
    SUDO="sudo"
  else
    SUDO=""
  fi
}

send_healing_alert() {
  local title="$1"
  local msg="$2"
  local sev="${3:-warning}"
  if [[ "${AUTO_ALERT}" == "true" && -x "${SCRIPT_DIR}/alert_dispatcher.sh" ]]; then
    if ! "${SCRIPT_DIR}/alert_dispatcher.sh" send --title "${title}" --message "${msg}" --severity "${sev}" --source "k3s-healer" >/dev/null; then
      echo "Warning: healing alert dispatch failed: ${title}" >&2
      return 1
    fi
  fi
}

cmd_status() {
  local disk_pressure=false
  local cert_expiring=false
  local crash_pods=0
  local oom_pods=0
  local healer_ready=true
  local data_unknown=false
  local crash_json oom_json

  if command -v kubectl >/dev/null 2>&1; then
    if kubectl get nodes -o jsonpath='{.items[*].status.conditions[?(@.type=="DiskPressure")].status}' 2>/dev/null | grep -qi "True"; then
      disk_pressure=true
    fi
    local pods_out
    if pods_out=$(kubectl get pods -A --no-headers 2>/dev/null); then
      crash_pods=$(printf '%s\n' "${pods_out}" | grep -c "CrashLoopBackOff" || true)
      crash_pods="${crash_pods:-0}"
    else
      data_unknown=true
      crash_pods=0
    fi
    local oom_out
    if oom_out=$(kubectl get pods -A -o jsonpath='{range .items[*].status.containerStatuses[*]}{.lastState.terminated.reason}{"\n"}{end}' 2>/dev/null); then
      oom_pods=$(printf '%s\n' "${oom_out}" | grep -c "OOMKilled" || true)
      oom_pods="${oom_pods:-0}"
    else
      data_unknown=true
      oom_pods=0
    fi
  else
    healer_ready=false
    data_unknown=true
  fi
  crash_json="${crash_pods}"
  oom_json="${oom_pods}"
  if [[ "${data_unknown}" == "true" ]]; then
    crash_json="null"
    oom_json="null"
  fi

  # Check disk space on root
  local disk_usage_pct
  disk_usage_pct=$(df -h / 2>/dev/null | awk 'NR==2 {print $5}' | tr -d '%' || true)
  if [[ ! "${disk_usage_pct}" =~ ^[0-9]+$ ]]; then
    disk_usage_pct=0
    data_unknown=true
  fi
  if [[ ${disk_usage_pct} -gt 85 ]]; then
    disk_pressure=true
  fi

  # Check cert expiry via certs script
  if [[ -x "${SCRIPT_DIR}/k3s_certs.sh" ]]; then
    local certs_json
    certs_json=$("${SCRIPT_DIR}/k3s_certs.sh" check --json 2>/dev/null || echo "{}")
    if printf '%s' "${certs_json}" | grep -Eq '"status": "(WARNING|EXPIRED)"'; then
      cert_expiring=true
    fi
  fi

  # Check Supabase GoTrue compatibility
  local supabase_compat_ok=true
  if command -v kubectl >/dev/null 2>&1 && kubectl get pod -n supabase supabase-postgres-0 >/dev/null 2>&1; then
    local op_cnt
    if op_cnt=$(kubectl exec -n supabase supabase-postgres-0 -- psql -U postgres -d postgres -c "SELECT count(*) FROM pg_operator WHERE oprname = '=' AND oprleft = 'uuid'::regtype AND oprright = 'text'::regtype;" -A -t 2>/dev/null); then
      op_cnt=$(printf '%s' "${op_cnt}" | tr -d '[:space:]')
      if [[ "${op_cnt}" != "1" ]]; then
        supabase_compat_ok=false
      fi
    else
      # Exec failure is unknown, not "operator missing".
      supabase_compat_ok=null
      data_unknown=true
    fi
  fi
  local cluster_health='"HEALTHY"'
  if [[ "${disk_pressure}" == "true" || "${cert_expiring}" == "true" || "${supabase_compat_ok}" == "false" || ${crash_pods} -gt 0 ]]; then
    cluster_health='"DEGRADED"'
  elif [[ "${data_unknown}" == "true" ]]; then
    cluster_health='"UNKNOWN"'
  fi

  if [[ "${JSON_OUTPUT}" == "true" ]]; then
    cat << EOF
{
  "healerReady": ${healer_ready},
  "clusterHealth": ${cluster_health},
  "conditions": {
    "diskPressure": ${disk_pressure},
    "rootDiskUsagePct": ${disk_usage_pct},
    "certExpiringSoon": ${cert_expiring},
    "crashLoopPods": ${crash_json},
    "oomKilledPods": ${oom_json},
    "supabaseCompatOk": ${supabase_compat_ok}
  },
  "availableRunbooks": [
    "runbook_disk_pressure",
    "runbook_cert_expiry",
    "runbook_crash_loop",
    "runbook_supabase_compat"
  ]
}
EOF
    return 0
  fi

  echo "============================================================"
  echo "K3s Autonomous Self-Healing Watchdog Status"
  echo "============================================================"
  echo "Healer Daemon Ready    : YES"
  echo "Disk Pressure Detected : $( [[ "${disk_pressure}" == "true" ]] && echo "CRITICAL (${disk_usage_pct}% used)" || echo "NORMAL (${disk_usage_pct}% used)" )"
  echo "TLS Certificate Expiry : $( [[ "${cert_expiring}" == "true" ]] && echo "EXPIRING (<14 days)" || echo "VALID" )"
  echo "CrashLoopBackOff Pods  : ${crash_pods}"
  echo "OOMKilled Pods         : ${oom_pods}"
  echo "Supabase Auth Compat   : $( [[ "${supabase_compat_ok}" == "true" ]] && echo "COMPATIBLE" || echo "NEEDS REPAIR" )"
  echo "------------------------------------------------------------"
  echo "Runbooks Ready: disk_pressure, cert_expiry, crash_loop, supabase_compat"
  echo "============================================================"
}

runbook_disk_pressure() {
  echo "--> [RUNBOOK: disk_pressure] Executing automated container image & journal prune..."
  check_root

  if [[ "${DRY_RUN}" == "true" ]]; then
    echo "[DRY-RUN] Would prune crictl images and vacuum systemd journal logs."
    return 0
  fi

  # No log truncation: destroying pod logs to free space hides the
  # evidence needed to diagnose the pressure.
  local failures=0 actions=0
  if command -v crictl >/dev/null 2>&1; then
    actions=$((actions + 1))
    if ! ${SUDO} crictl rmi --prune; then
      echo "Error: crictl image prune failed." >&2
      failures=$((failures + 1))
    fi
  fi
  if command -v journalctl >/dev/null 2>&1; then
    actions=$((actions + 1))
    if ! ${SUDO} journalctl --vacuum-size=200M; then
      echo "Error: journal vacuum failed." >&2
      failures=$((failures + 1))
    fi
  fi
  if [[ ${actions} -eq 0 ]]; then
    echo "Error: neither crictl nor journalctl available; no disk remediation performed." >&2
    return 1
  fi
  if [[ ${failures} -gt 0 ]]; then
    echo "Error: disk pressure remediation had ${failures} failure(s)." >&2
    return 1
  fi
  send_healing_alert "Self-Healing: Disk Pressure Remediated" "Automated image pruning and journal vacuum completed." "info" || true
  echo "--> [RUNBOOK: disk_pressure] Pruning completed successfully."
}

runbook_cert_expiry() {
  echo "--> [RUNBOOK: cert_expiry] Triggering zero-downtime certificate rotation..."
  if [[ "${DRY_RUN}" == "true" ]]; then
    echo "[DRY-RUN] Would execute ${SCRIPT_DIR}/k3s_certs.sh rotate."
    return 0
  fi
  if [[ ! -x "${SCRIPT_DIR}/k3s_certs.sh" ]]; then
    echo "Error: ${SCRIPT_DIR}/k3s_certs.sh not found/executable; certificates NOT rotated." >&2
    return 1
  fi
  if ! "${SCRIPT_DIR}/k3s_certs.sh" rotate; then
    echo "Error: certificate rotation failed." >&2
    return 1
  fi
  send_healing_alert "Self-Healing: TLS Certificates Rotated" "Cluster certificates automatically rotated ahead of expiry." "info" || true
}

runbook_crash_loop() {
  echo "--> [RUNBOOK: crash_loop] Diagnosing CrashLoopBackOff pods..."
  if ! command -v kubectl >/dev/null 2>&1; then
    echo "Error: kubectl not found; crash-loop remediation did NOT run." >&2
    return 1
  fi
  local pods_out
  if ! pods_out=$(kubectl get pods -A --no-headers 2>/dev/null); then
    echo "Error: kubectl get pods failed; crash-loop state unknown." >&2
    return 1
  fi
  local crash_lines
  crash_lines=$(printf '%s\n' "${pods_out}" | grep "CrashLoopBackOff" || true)
  if [[ -z "${crash_lines}" ]]; then
    echo "No CrashLoopBackOff pods detected."
    return 0
  fi

  local failures=0
  local ns pod _ready _status restarts rest
  while read -r ns pod _ready _status restarts rest; do
    [[ -n "${ns}" && -n "${pod}" ]] || continue
    restarts="${restarts%%[^0-9]*}"
    [[ "${restarts}" =~ ^[0-9]+$ ]] || restarts=0
    echo "  * Analyzing failing pod: ${pod} (Namespace: ${ns}, restarts: ${restarts})"
    # Evidence gate: only recycle pods that have actually looped.
    if [[ ${restarts} -lt ${CRASHLOOP_MIN_RESTARTS} ]]; then
      echo "    Skipping: ${restarts} restarts below threshold ${CRASHLOOP_MIN_RESTARTS}."
      continue
    fi
    if [[ "${DRY_RUN}" == "true" ]]; then
      echo "    [DRY-RUN] Would recycle pod ${pod} (normal delete, no force)."
      continue
    fi
    local reason
    reason=$(kubectl get pod -n "${ns}" "${pod}" -o jsonpath='{.status.containerStatuses[0].lastState.terminated.reason}' 2>/dev/null || echo "Unknown")
    echo "    Last termination reason: ${reason} (restarts: ${restarts})"
    if [[ "${reason}" == "OOMKilled" ]]; then
      echo "    Notice: Pod hit memory limit. VPA recommendation needed."
    fi
    # Normal delete only: never --force/--grace-period=0 from the healer.
    if kubectl delete pod -n "${ns}" "${pod}"; then
      send_healing_alert "Self-Healing: Recycled Failing Pod" "Pod ${pod} (${ns}) recycled due to ${reason} after ${restarts} restarts." "warning" || true
    else
      echo "Error: failed to delete pod ${ns}/${pod}." >&2
      failures=$((failures + 1))
    fi
  done <<< "${crash_lines}"
  [[ ${failures} -eq 0 ]]
}

runbook_supabase_compat() {
  echo "--> [RUNBOOK: supabase_compat] Ensuring PostgreSQL operators & schema migrations for GoTrue auth compatibility..."
  if ! command -v kubectl >/dev/null 2>&1; then
    echo "Error: kubectl not found; supabase remediation did NOT run." >&2
    return 1
  fi

  if ! kubectl get pod -n supabase supabase-postgres-0 >/dev/null 2>&1; then
    echo "  [INFO] supabase/supabase-postgres-0 pod not present, skipping."
    return 2
  fi

  if [[ "${DRY_RUN}" == "true" ]]; then
    echo "  [DRY-RUN] Would inject uuid=text and text=uuid operators and backfill auth.schema_migrations in supabase-postgres-0."
    return 0
  fi

  echo "  * Injecting uuid=text and text=uuid operators into pg_catalog..."
  if ! kubectl exec -i -n supabase supabase-postgres-0 -- psql -U postgres -d postgres -v ON_ERROR_STOP=1 <<-EOSQL

    CREATE OR REPLACE FUNCTION pg_catalog.uuid_eq_text(uuid, text) RETURNS boolean AS \$\$
      SELECT CASE WHEN \$2 ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\$' THEN \$1 = \$2::uuid ELSE false END;
    \$\$ LANGUAGE sql IMMUTABLE PARALLEL SAFE;

    DO \$\$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_operator WHERE oprname = '=' AND oprleft = 'uuid'::regtype AND oprright = 'text'::regtype) THEN
        CREATE OPERATOR pg_catalog.= (
          LEFTARG = uuid,
          RIGHTARG = text,
          FUNCTION = pg_catalog.uuid_eq_text,
          COMMUTATOR = =,
          NEGATOR = <>
        );
      END IF;
    END \$\$;

    CREATE OR REPLACE FUNCTION pg_catalog.text_eq_uuid(text, uuid) RETURNS boolean AS \$\$
      SELECT CASE WHEN \$1 ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\$' THEN \$1::uuid = \$2 ELSE false END;
    \$\$ LANGUAGE sql IMMUTABLE PARALLEL SAFE;

    DO \$\$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_operator WHERE oprname = '=' AND oprleft = 'text'::regtype AND oprright = 'uuid'::regtype) THEN
        CREATE OPERATOR pg_catalog.= (
          LEFTARG = text,
          RIGHTARG = uuid,
          FUNCTION = pg_catalog.text_eq_uuid,
          COMMUTATOR = =,
          NEGATOR = <>
        );
      END IF;
    END \$\$;

    DO \$\$
    BEGIN
      IF EXISTS (SELECT FROM information_schema.tables WHERE table_schema = 'auth' AND table_name = 'schema_migrations') THEN
        INSERT INTO auth.schema_migrations (version) VALUES
        ('00'), ('20210710035447'), ('20210722035447'), ('20210730183235'), ('20210909172000'),
        ('20210927181326'), ('20211122151130'), ('20211124214934'), ('20211202183645'), ('20220114185221'),
        ('20220114185340'), ('20220224000811'), ('20220323170000'), ('20220429102000'), ('20220531120530'),
        ('20220614074223'), ('20220811173540'), ('20221003041349'), ('20221003041400'), ('20221011041400'),
        ('20221020193600'), ('20221021073300'), ('20221021082433'), ('20221027105023'), ('20221114143122'),
        ('20221114143410'), ('20221125140132'), ('20221208132122'), ('20221215195500'), ('20221215195800'),
        ('20221215195900'), ('20230116124310'), ('20230116124412'), ('20230131181311'), ('20230322519590'),
        ('20230402418590'), ('20230411005111'), ('20230508135423'), ('20230523124323'), ('20230818113222'),
        ('20230914180801'), ('20231027141322'), ('20231114161723'), ('20231117164230'), ('20240115144230'),
        ('20240214120130'), ('20240306115329'), ('20240314092811'), ('20240427152123'), ('20240612123726'),
        ('20240729123726'), ('20240802193726')
        ON CONFLICT (version) DO NOTHING;
      END IF;
    END \$\$;
EOSQL
  then
    echo "Error: supabase operator/migration SQL failed." >&2
    return 1
  fi

  # If GoTrue pod is crashing or has errors, restart it cleanly
  local gotrue_failing
  gotrue_failing=$(kubectl get pods -n supabase -l 'app.kubernetes.io/name=gotrue' --no-headers 2>/dev/null | grep -E "CrashLoopBackOff|Error" || true)
  if [[ -n "${gotrue_failing}" ]]; then
    echo "  * Recycling crashing GoTrue pod..."
    if ! kubectl delete pod -n supabase -l 'app.kubernetes.io/name=gotrue'; then
      echo "Error: failed to recycle GoTrue pod." >&2
      return 1
    fi
  fi

  send_healing_alert "Self-Healing: Supabase GoTrue Remediated" "PostgreSQL operators and migrations verified for GoTrue." "info" || true
  echo "--> [RUNBOOK: supabase_compat] Remediation finished successfully."
}

cmd_heal() {
  local executed=() failed=() skipped=()

  heal_log() {
    if [[ "${JSON_OUTPUT}" == "true" ]]; then
      echo "$@" >&2
    else
      echo "$@"
    fi
  }
  run_one() {
    local name="$1" fn="$2" rc=0
    if [[ "${JSON_OUTPUT}" == "true" ]]; then
      "${fn}" >&2 || rc=$?
    else
      "${fn}" || rc=$?
    fi
    case ${rc} in
      0) executed+=("${name}") ;;
      2) skipped+=("${name}") ;;
      *) failed+=("${name}") ;;
    esac
  }
  json_list() {
    local out="" item
    for item in "$@"; do
      [[ -n "${out}" ]] && out+=", "
      out+="\"$(json_escape "${item}")\""
    done
    printf '%s' "${out}"
  }
  heal_report() {
    local success=true
    [[ ${#failed[@]} -gt 0 ]] && success=false
    if [[ -n "${SPECIFIED_RUNBOOK}" && ${#executed[@]} -eq 0 ]]; then
      success=false
    fi
    if [[ "${JSON_OUTPUT}" == "true" ]]; then
      cat << EOF
{
  "success": ${success},
  "dryRun": ${DRY_RUN},
  "actionsExecuted": [$(json_list "${executed[@]}")],
  "actionsFailed": [$(json_list "${failed[@]}")],
  "actionsSkipped": [$(json_list "${skipped[@]}")],
  "timestamp": "$(date -u +'%Y-%m-%dT%H:%M:%SZ')"
}
EOF
    elif [[ "${success}" == "true" ]]; then
      echo "Self-healing execution sequence complete."
      echo "============================================================"
    else
      echo "Self-healing FAILED: failed=[${failed[*]}] skipped=[${skipped[*]}]" >&2
    fi
    [[ "${success}" == "true" ]]
  }

  heal_log "============================================================"
  heal_log "Executing Autonomous Self-Healing Sequence"
  heal_log "============================================================"

  if [[ -n "${SPECIFIED_RUNBOOK}" ]]; then
    heal_log "Targeted runbook requested: ${SPECIFIED_RUNBOOK}"
    case "${SPECIFIED_RUNBOOK}" in
      runbook_disk_pressure|disk_pressure)
        run_one "runbook_disk_pressure" runbook_disk_pressure ;;
      runbook_cert_expiry|cert_expiry)
        run_one "runbook_cert_expiry" runbook_cert_expiry ;;
      runbook_crash_loop|crash_loop)
        run_one "runbook_crash_loop" runbook_crash_loop ;;
      runbook_supabase_compat|supabase_compat)
        run_one "runbook_supabase_compat" runbook_supabase_compat ;;
      *)
        echo "Unknown runbook: ${SPECIFIED_RUNBOOK}" >&2
        failed+=("${SPECIFIED_RUNBOOK}")
        ;;
    esac
    heal_report
    return $?
  fi

  # 1. Disk Pressure
  local disk_usage
  disk_usage=$(df -h / 2>/dev/null | awk 'NR==2 {print $5}' | tr -d '%' || true)
  if [[ "${disk_usage}" =~ ^[0-9]+$ && ${disk_usage} -gt 85 ]]; then
    run_one "runbook_disk_pressure" runbook_disk_pressure
  fi

  # 2. TLS Certs Expiry
  if [[ -x "${SCRIPT_DIR}/k3s_certs.sh" ]]; then
    local certs_json
    certs_json=$("${SCRIPT_DIR}/k3s_certs.sh" check --json 2>/dev/null || echo "{}")
    if printf '%s' "${certs_json}" | grep -Eq '"status": "(WARNING|EXPIRED)"'; then
      run_one "runbook_cert_expiry" runbook_cert_expiry
    fi
  fi

  # 3. Supabase GoTrue Compatibility: only when the pod exists and
  # the operator count is provably not 1. Exec failure is unknown.
  if command -v kubectl >/dev/null 2>&1 && kubectl get pod -n supabase supabase-postgres-0 >/dev/null 2>&1; then
    local op_cnt
    if op_cnt=$(kubectl exec -n supabase supabase-postgres-0 -- psql -U postgres -d postgres -c "SELECT count(*) FROM pg_operator WHERE oprname = '=' AND oprleft = 'uuid'::regtype AND oprright = 'text'::regtype;" -A -t 2>/dev/null); then
      op_cnt=$(printf '%s' "${op_cnt}" | tr -d '[:space:]')
      if [[ "${op_cnt}" != "1" ]]; then
        run_one "runbook_supabase_compat" runbook_supabase_compat
      fi
    else
      echo "Warning: supabase operator check failed (exec error); compat state unknown, remediation not run blindly." >&2
      failed+=("runbook_supabase_compat")
    fi
  fi

  # 4. CrashLoopBackOff Pods
  run_one "runbook_crash_loop" runbook_crash_loop

  heal_report
}

cmd_daemon() {
  local interval="${VOW_HEALER_INTERVAL:-60}"
  if [[ ! "${interval}" =~ ^[0-9]+$ || ${interval} -lt 1 ]]; then
    echo "Error: VOW_HEALER_INTERVAL must be a positive integer." >&2
    return 1
  fi
  echo "--> Starting K3s Self-Healing Watchdog Daemon (Interval: ${interval}s)..."
  while true; do
    if ! cmd_heal; then
      echo "Warning: healer pass failed; see runbook errors above." >&2
    fi
    sleep "${interval}"
  done
}

case "${ACTION}" in
  status|scan|check)
    cmd_status
    ;;
  heal|run|auto)
    cmd_heal
    ;;
  daemon)
    cmd_daemon
    ;;
  *)
    echo "Unknown action: ${ACTION} (expected status|scan|heal|daemon)" >&2
    exit 1
    ;;
esac
