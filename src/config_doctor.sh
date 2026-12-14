#!/usr/bin/env bash
# ==============================================================================
# Vigilant Octo Waffle - Configuration Doctor & Dependency Reconciler
# ==============================================================================
set -euo pipefail

# ANSI formatting
GREEN='\033[0;32m'
RED='\033[0;31m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
CYAN='\033[0;36m'
BOLD='\033[1m'
NC='\033[0m' # No Color

THIS_CWD="$(pwd)"
MODE="check" # check, fix, json
STRICT="false"
CHECK_CLUSTER="false"

usage() {
  cat << EOF
${BOLD}Usage:${NC} ./up config:doctor [OPTIONS]

Inspect, validate, and automatically fix configuration drift, stale variable cascades,
quote corruptions, and namespace discrepancies in .env.

${BOLD}Options:${NC}
  --check        Run diagnostic check and print human-readable report (default)
  --fix          Automatically reconcile stale variables and update .env
  --json         Output raw JSON report
  --cluster      Also check live Kubernetes cluster for namespace presence
  --strict       Exit with code 1 if any warnings or errors are present
  --help, -h     Show this help message

${BOLD}Examples:${NC}
  ./up config:doctor
  ./up config:doctor --fix
  ./up config:doctor --check --cluster
EOF
  exit 0
}

# Parse flags
while [[ $# -gt 0 ]]; do
  case "$1" in
    --check)
      MODE="check"
      shift
      ;;
    --fix)
      MODE="fix"
      shift
      ;;
    --json)
      MODE="json"
      shift
      ;;
    --cluster)
      CHECK_CLUSTER="true"
      shift
      ;;
    --strict)
      STRICT="true"
      shift
      ;;
    --help|-h)
      usage
      ;;
    *)
      echo -e "${RED}Unknown option:${NC} $1" >&2
      exit 1
      ;;
  esac
done


# Execute Node engine doctor if available
run_node_doctor() {
  # Static program text; mode travels via environment, never string
  # interpolation into node -e.
  if command -v node >/dev/null 2>&1 && [[ -f "./packages/orchestrator/dist/index.js" ]]; then
    VOW_DOCTOR_MODE="${MODE}" node --input-type=module -e '
      import { checkConfig, reconcileConfig } from "./packages/orchestrator/dist/index.js";
      const root = process.cwd();
      const report = process.env.VOW_DOCTOR_MODE === "fix"
        ? reconcileConfig(root, { applyFixes: true })
        : checkConfig(root);
      console.log(JSON.stringify(report));
    ' 2>/dev/null || return 1
  else
    return 1
  fi
}

# --fix backs up .env before the reconciler rewrites it.
if [[ "${MODE}" == "fix" && -f .env ]]; then
  cp -f .env .env.bak
  echo "Backed up .env to .env.bak before applying fixes." >&2
fi

REPORT_JSON=""
if REPORT_JSON=$(run_node_doctor); then
  USE_NODE_REPORT="true"
else
  USE_NODE_REPORT="false"
fi

if [[ "${MODE}" == "json" ]]; then
  if [[ "${USE_NODE_REPORT}" == "true" ]]; then
    echo "${REPORT_JSON}"
  else
    echo "{\"error\": \"Node.js orchestrator engine not compiled. Run pnpm build first.\"}" >&2
    exit 1
  fi
  exit 0
fi

echo -e "\n${BOLD}${CYAN}================================================================${NC}"
echo -e "${BOLD}${CYAN}   🥞 Vigilant Octo Waffle - Configuration Doctor (Phase 1)   ${NC}"
echo -e "${BOLD}${CYAN}================================================================${NC}\n"

# Safe KEY=VALUE parse of the keys this script displays. .env and
# default.env are NEVER sourced: sourcing executes $(...) in values.
# Precedence: real environment > .env > src/default.env.
DOCTOR_KEYS="THIS_NAME THIS_NAMESPACE THIS_DOMAIN THIS_SECRETS THIS_K8S_TYPE THIS_CLUSTER_INGRESS THIS_CD_RUNNER"
load_doctor_env() {
  local file="$1" line key val
  [[ -f "${file}" ]] || return 0
  while IFS= read -r line || [[ -n "${line}" ]]; do
    line="${line#export }"
    [[ "${line}" =~ ^([A-Z][A-Z0-9_]*)=(.*)$ ]] || continue
    key="${BASH_REMATCH[1]}"
    case " ${DOCTOR_KEYS} " in
      *" ${key} "*) ;;
      *) continue ;;
    esac
    if [[ -z "${!key:-}" ]]; then
      val="${BASH_REMATCH[2]}"
      val="${val%\"}"
      val="${val#\"}"
      printf -v "${key}" '%s' "${val}"
    fi
  done < "${file}"
}
if [[ ! -f .env ]]; then
  echo -e "${YELLOW}⚠️  Warning:${NC} .env file does not exist. Using defaults from src/default.env."
fi
load_doctor_env .env
load_doctor_env ./src/default.env

TOTAL_ERRORS=0
TOTAL_WARNINGS=0
TOTAL_FIXES=0

if [[ "${USE_NODE_REPORT}" == "true" ]]; then
  # Report JSON reaches node via stdin, never interpolated into the
  # program text. The summary line is machine-read; the rest is the
  # human report (fixes applied + remaining post-fix issues).
  DOCTOR_RENDER=$(printf '%s' "${REPORT_JSON}" | VOW_DOCTOR_MODE="${MODE}" node -e '
    let data = "";
    process.stdin.on("data", (c) => { data += c; });
    process.stdin.on("end", () => {
      const report = JSON.parse(data);
      const summary = report.summary || {};
      const fixes = report.fixesApplied || {};
      console.log([summary.totalIssues || 0, summary.errors || 0,
        summary.warnings || 0, summary.fixable || 0,
        Object.keys(fixes).length].join(" "));
      if (process.env.VOW_DOCTOR_MODE === "fix" && Object.keys(fixes).length > 0) {
        console.log("FIXES:");
        for (const [k, v] of Object.entries(fixes)) {
          console.log("  \u2022 " + k + ": \"" + v.from + "\" -> \"" + v.to + "\"");
        }
      }
      const issues = report.issues || [];
      if (issues.length > 0) {
        console.log("ISSUES:");
        for (const i of issues) {
          const badge = i.severity === "error" ? "[ERROR]" : "[WARN]";
          console.log("  " + badge + " " + i.key + ": " + i.message);
          if (i.currentValue !== undefined) console.log("    Current:   \"" + i.currentValue + "\"");
          if (i.suggestedValue !== undefined) {
            console.log("    Suggested: \"" + i.suggestedValue + "\" (Auto-fixable: " + i.autoFixable + ")");
          }
        }
      }
    });
  ')
  read -r TOTAL_ISSUES TOTAL_ERRORS TOTAL_WARNINGS FIXABLE FIXES_COUNT <<< "$(printf '%s\n' "${DOCTOR_RENDER}" | head -n 1)"
  TOTAL_FIXES="${FIXES_COUNT:-0}"

  if [[ "${MODE}" == "fix" && ${TOTAL_FIXES} -gt 0 ]]; then
    echo -e "${GREEN}${BOLD}✓ Applied ${TOTAL_FIXES} automated configuration cascade fixes to .env:${NC}"
    printf '%s\n' "${DOCTOR_RENDER}" | sed -n '/^FIXES:/,/^ISSUES:/p' | grep -v '^FIXES:' | grep -v '^ISSUES:' || true
    echo ""
  fi

  echo -e "${BOLD}Current Configuration Snapshot:${NC}"
  echo -e "  • ${BOLD}THIS_NAME:${NC}       ${CYAN}${THIS_NAME:-unset}${NC}"
  echo -e "  • ${BOLD}THIS_NAMESPACE:${NC}  ${CYAN}${THIS_NAMESPACE:-unset}${NC}"
  echo -e "  • ${BOLD}THIS_DOMAIN:${NC}     ${CYAN}${THIS_DOMAIN:-unset}${NC}"
  echo -e "  • ${BOLD}THIS_SECRETS:${NC}    ${CYAN}${THIS_SECRETS:-unset}${NC}"
  echo -e "  • ${BOLD}K8s Platform:${NC}    ${CYAN}${THIS_K8S_TYPE:-unset}${NC}"
  echo -e "  • ${BOLD}Ingress:${NC}         ${CYAN}${THIS_CLUSTER_INGRESS:-unset}${NC}"
  echo -e "  • ${BOLD}CD Runner:${NC}       ${CYAN}${THIS_CD_RUNNER:-unset}${NC}"
  echo ""

  if [[ ${TOTAL_ISSUES} -eq 0 ]]; then
    echo -e "${GREEN}${BOLD}✓ All configuration checks passed! No issues detected.${NC}\n"
  else
    if [[ "${MODE}" == "fix" ]]; then
      echo -e "${BOLD}Remaining issues after fixes (${TOTAL_ISSUES}):${NC}"
    else
      echo -e "${BOLD}Diagnostic Issues Found (${TOTAL_ISSUES}):${NC}"
    fi
    printf '%s\n' "${DOCTOR_RENDER}" | sed -n '/^ISSUES:/,$p' | grep -v '^ISSUES:' || true
    echo ""
    if [[ "${MODE}" != "fix" && ${FIXABLE} -gt 0 ]]; then
      echo -e "${YELLOW}👉 Run ${BOLD}./up config:doctor --fix${NC}${YELLOW} to automatically resolve ${FIXABLE} fixable issue(s).${NC}\n"
    fi
  fi
else
  # Pure bash inspection fallback
  echo -e "${BOLD}Configuration Snapshot (Bash Fallback):${NC}"
  echo -e "  • THIS_NAME:      ${THIS_NAME:-unset}"
  echo -e "  • THIS_NAMESPACE: ${THIS_NAMESPACE:-unset}"
  echo -e "  • THIS_DOMAIN:    ${THIS_DOMAIN:-unset}"
  echo -e "  • THIS_SECRETS:   ${THIS_SECRETS:-unset}"
  echo ""

  if [[ -n "${THIS_NAMESPACE:-}" && -n "${THIS_NAME:-}" && "${THIS_NAMESPACE}" != "${THIS_NAME}" ]]; then
    echo -e "${YELLOW}[WARN] THIS_NAMESPACE (${THIS_NAMESPACE}) differs from THIS_NAME (${THIS_NAME}).${NC}"
    ((++TOTAL_WARNINGS))
  fi
fi

# Optional cluster verification
if [[ "${CHECK_CLUSTER}" == "true" ]]; then
  echo -e "${BOLD}Live Cluster Namespace Verification:${NC}"
  if kubectl get nodes >/dev/null 2>&1; then
    echo -e "  ${GREEN}✓ Cluster is reachable via kubectl.${NC}"
    for ns in "${THIS_NAME:-}" "${THIS_NAMESPACE:-}" monitoring nfs-server cert-manager; do
      [[ "${ns}" =~ ^[a-z0-9]([-a-z0-9]*[a-z0-9])?$ ]] || continue
      if kubectl get namespace "$ns" >/dev/null 2>&1; then
        echo -e "  • Namespace ${BOLD}$ns${NC}: ${GREEN}Active${NC}"
      else
        echo -e "  • Namespace ${BOLD}$ns${NC}: ${RED}Missing${NC}"
        ((++TOTAL_WARNINGS))
      fi
    done
  else
    echo -e "  ${YELLOW}⚠️  Kubernetes cluster is not running or unreachable.${NC}"
  fi
  echo ""
fi

if [[ "${STRICT}" == "true" && (${TOTAL_ERRORS} -gt 0 || ${TOTAL_WARNINGS} -gt 0) ]]; then
  exit 1
fi

exit 0
