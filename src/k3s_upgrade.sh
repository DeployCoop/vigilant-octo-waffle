#!/usr/bin/env bash
# ==============================================================================
# src/k3s_upgrade.sh - Zero-Downtime Coordinated Rolling Upgrade Engine
# ==============================================================================
# Safely rolls out K3s upgrades across control-plane and worker nodes with
# pre-upgrade snapshots, node cordoning/draining, and health validation.
# ==============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

# Test seam: VOW_NO_PATH_PREFIX=1 keeps the caller's PATH (stub harness).
if [[ "${VOW_NO_PATH_PREFIX:-}" != "1" ]]; then
  export PATH="/usr/local/bin:/usr/local/sbin:/usr/bin:/usr/sbin:/bin:/sbin:${PATH}"
fi

# Sibling-script seams (stub harness substitutes recording fakes).
ETCD_SCRIPT="${VOW_K3S_ETCD_SCRIPT:-${SCRIPT_DIR}/k3s_etcd.sh}"
DRAIN_SCRIPT="${VOW_K3S_DRAIN_SCRIPT:-${SCRIPT_DIR}/k3s_drain.sh}"

# Fail-closed (Batch D1): every phase failure is recorded; the success
# banner prints only when this list is empty, and the exit code is
# non-zero otherwise. A node whose upgrade step failed is never
# uncordoned back into service.
FAILURES=()
record_failure() {
  FAILURES+=("$1")
  echo "ERROR: $1" >&2
}

TARGET_VERSION=""
TARGETS_FILE=""
SKIP_SNAPSHOT=false
DRY_RUN=false

usage() {
  cat << 'EOF'
Usage: ./src/k3s_upgrade.sh [version] [options]

Zero-downtime rolling upgrade orchestrator for K3s clusters.

Arguments:
  version                   Target K3s version (e.g. v1.32.13+k3s1). If omitted, installs latest stable.

Options:
      --targets <file>      Path to worker targets file for fleet upgrades
      --skip-snapshot       Skip creating an etcd backup snapshot before starting
      --dry-run             Simulate upgrade steps without applying changes
  -h, --help                Show this help message

Examples:
  # Rolling upgrade to a specific release:
  ./src/k3s_upgrade.sh v1.32.13+k3s1

  # Dry-run validation of rolling upgrade:
  ./src/k3s_upgrade.sh v1.32.13+k3s1 --dry-run
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --targets)
      TARGETS_FILE="$2"
      shift 2
      ;;
    --skip-snapshot)
      SKIP_SNAPSHOT=true
      shift
      ;;
    --dry-run)
      DRY_RUN=true
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    -*)
      echo "Unknown option: $1" >&2
      usage
      exit 1
      ;;
    *)
      if [[ -z "${TARGET_VERSION}" ]]; then
        TARGET_VERSION="$1"
      fi
      shift
      ;;
  esac
done

if [[ -z "${TARGETS_FILE}" ]]; then
  if [[ -f "${PROJECT_ROOT}/targets" ]]; then
    TARGETS_FILE="${PROJECT_ROOT}/targets"
  elif [[ -f "targets" ]]; then
    TARGETS_FILE="targets"
  fi
fi

echo "============================================================"
echo "K3s Production Zero-Downtime Rolling Upgrade Engine"
echo "============================================================"
echo "Target Version : ${TARGET_VERSION:-latest stable}"
echo "Pre-Snapshot   : $(if [[ "${SKIP_SNAPSHOT}" == "true" ]]; then echo "Disabled"; else echo "Enabled"; fi)"
echo "Dry Run Mode   : ${DRY_RUN}"
echo "============================================================"

# Step 1: Pre-Upgrade etcd Snapshot
if [[ "${SKIP_SNAPSHOT}" == "false" && "${DRY_RUN}" == "false" ]]; then
  echo ""
  echo ">>> [Phase 1/3] Creating pre-upgrade disaster recovery etcd snapshot..."
  SNAP_NAME="pre-upgrade-$(date +%Y%m%d-%H%M%S)"
  if ! "${ETCD_SCRIPT}" snapshot save "${SNAP_NAME}"; then
    echo "ERROR: pre-upgrade etcd snapshot '${SNAP_NAME}' failed; aborting upgrade." >&2
    echo "Re-run with --skip-snapshot only if you accept upgrading without a restore point." >&2
    exit 1
  fi
else
  echo ""
  echo ">>> [Phase 1/3] Skipping pre-upgrade snapshot."
fi

# Step 2: Control-Plane Upgrade
echo ""
echo ">>> [Phase 2/3] Upgrading primary control-plane server..."
CURRENT_NODE=$(hostname)

if [[ "${DRY_RUN}" == "true" ]]; then
  echo "[DRY-RUN] Would drain control-plane node: ${CURRENT_NODE}"
  echo "[DRY-RUN] Would upgrade K3s server binary to ${TARGET_VERSION:-latest}"
  echo "[DRY-RUN] Would wait for node Ready and uncordon: ${CURRENT_NODE}"
else
  cp_cordoned=false
  if command -v kubectl >/dev/null 2>&1 && kubectl get node "${CURRENT_NODE}" >/dev/null 2>&1; then
    echo "Cordoning control-plane: ${CURRENT_NODE}..."
    if ! "${DRAIN_SCRIPT}" cordon "${CURRENT_NODE}"; then
      echo "ERROR: failed to cordon control-plane node '${CURRENT_NODE}'; aborting before upgrade." >&2
      exit 1
    fi
    cp_cordoned=true
  else
    echo "ERROR: kubectl cannot see control-plane node '${CURRENT_NODE}'; cannot verify the upgrade, aborting." >&2
    exit 1
  fi

  echo "Applying K3s version upgrade on control plane..."
  UPGRADE_ENV=()
  if [[ -n "${TARGET_VERSION}" ]]; then
    UPGRADE_ENV+=(INSTALL_K3S_VERSION="${TARGET_VERSION}")
  fi
  # TODO(M5): get.k3s.io installer is executed without a pinned
  # checksum (upstream publishes none in-repo); pipefail + -fsSL at least
  # fail closed on download errors. Pin INSTALL_K3S_VERSION to a release
  # and verify its published sha256 before piping to sh.
  if ! env "${UPGRADE_ENV[@]}" curl -fsSL https://get.k3s.io | sh -s -; then
    echo "ERROR: control-plane installer failed; node '${CURRENT_NODE}' left cordoned for inspection." >&2
    exit 1
  fi

  echo "Restarting K3s service..."
  if ! sudo systemctl restart k3s; then
    echo "ERROR: 'systemctl restart k3s' failed; node '${CURRENT_NODE}' left cordoned for inspection." >&2
    exit 1
  fi

  echo "Waiting for control-plane Ready condition..."
  if ! kubectl wait --for=condition=Ready "node/${CURRENT_NODE}" --timeout=120s; then
    echo "ERROR: control-plane node '${CURRENT_NODE}' did not become Ready; left cordoned for inspection." >&2
    exit 1
  fi
  if [[ "${cp_cordoned}" == "true" ]]; then
    if ! "${DRAIN_SCRIPT}" uncordon "${CURRENT_NODE}"; then
      record_failure "failed to uncordon control-plane node '${CURRENT_NODE}' after upgrade"
    fi
  fi
fi

# Step 3: Rolling Upgrade of Worker Fleet
echo ""
echo ">>> [Phase 3/3] Rolling upgrade across worker fleet..."
if [[ -n "${TARGETS_FILE}" && -f "${TARGETS_FILE}" ]]; then
  while IFS= read -r host || [[ -n "${host}" ]]; do
    host=$(echo "${host}" | tr -d '\r' | sed 's/^[ \t]*//;s/[ \t]*$//')
    [[ -z "${host}" || "${host}" =~ ^# ]] && continue

    echo "------------------------------------------------------------"
    echo "Upgrading Worker Node: ${host}..."
    if [[ "${DRY_RUN}" == "true" ]]; then
      echo "[DRY-RUN] Would drain ${host}, upgrade K3s agent, and uncordon."
    else
      # Drain worker first; a failed drain means the node may still be
      # serving workloads, so do not upgrade it.
      node_name="${host##*@}"
      if ! "${DRAIN_SCRIPT}" drain "${node_name}" --grace-period 30; then
        record_failure "drain failed for worker '${host}'; upgrade skipped for this node"
        continue
      fi

      echo "Executing remote upgrade on ${host}..."
      # Pass the version via remote-side env argv (the same pattern as the
      # control-plane phase's local `env` call), never interpolated into a
      # remote shell string: a quote in TARGET_VERSION used to terminate
      # the export assignment and run following text on the remote host.
      # ssh joins argv with spaces for the remote shell, so both the
      # version value and the -c script are %q-quoted into single words
      # that the remote shell unescapes back to their literal values.
      # TODO(M5): same unpinned-checksum residual as the local phase.
      remote_script='set -euo pipefail; curl -fsSL https://get.k3s.io | sh -s - && { sudo systemctl restart k3s-agent || sudo systemctl restart k3s; }'
      ssh_upgrade_cmd=(ssh -o BatchMode=yes -o ConnectTimeout=5 "${host}" env)
      if [[ -n "${TARGET_VERSION}" ]]; then
        ssh_upgrade_cmd+=("INSTALL_K3S_VERSION=$(printf '%q' "${TARGET_VERSION}")")
      fi
      ssh_upgrade_cmd+=(bash -c "$(printf '%q' "${remote_script}")")
      if ! "${ssh_upgrade_cmd[@]}"; then
        record_failure "remote upgrade failed on worker '${host}'; node left cordoned for inspection"
        continue
      fi

      # Uncordon only after a verified remote upgrade.
      if ! "${DRAIN_SCRIPT}" uncordon "${node_name}"; then
        record_failure "failed to uncordon worker '${host}' after upgrade"
      fi
    fi
  done < "${TARGETS_FILE}"
else
  echo "No remote targets file found. Standalone master upgrade complete."
fi

echo ""
if [[ ${#FAILURES[@]} -gt 0 ]]; then
  echo "============================================================" >&2
  echo "Rolling Upgrade FAILED with ${#FAILURES[@]} failure(s):" >&2
  for failure in "${FAILURES[@]}"; do
    echo "  - ${failure}" >&2
  done
  echo "============================================================" >&2
  exit 1
fi
echo "============================================================"
echo "Rolling Upgrade Completed Successfully!"
echo "============================================================"
if [[ "${DRY_RUN}" != "true" ]] && command -v kubectl >/dev/null 2>&1; then
  kubectl get nodes -o wide
fi
echo "============================================================"
