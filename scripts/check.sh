#!/usr/bin/env bash
# Plan III §9.1 — root `pnpm check`: run locally everything the seven
# required branch-protection checks judge, in CI order, and print a
# summary table (gate -> PASS / SKIPPED / FAIL).
#
# Gates mirrored from .github/workflows/ci.yml:
#   1. Tests & typecheck   (orchestrator / web / ink / githubio tests;
#                            web+ink+githubio typechecks; orchestrator
#                            typechecks via its build)
#   2. Production build    (pnpm build; plus the Docker image build and
#                            the compose boot + catalog smoke when docker
#                            is present)
#   3. Lint                (pnpm -r lint, with each package's budget)
#   4. ShellCheck          (error severity gate + warning budget, exactly
#                            as CI invokes it)
#   5. Shell tests         (bash scripts/tests/run.sh)
#   6. Secrets scan        (gitleaks over the change range, as CI does)
#   7. Analyze (CodeQL)    — CI-only; always SKIPPED here, loudly.
#
# Tools absent locally are NEVER a silent pass: the gate prints a loud
# SKIPPED block naming the missing tool and what CI enforces instead,
# and the summary marks the gate SKIPPED. The script exits non-zero if
# any gate that ran FAILs; SKIPPED gates do not fail the run.
#
# Binary-gated tests (CI runs them with VOW_BINARY_REQUIRED=1 and
# VOW_PARITY_REQUIRED=1 after installing helm, mkcert, yq, envsubst):
# locally each REQUIRED flag is set only when its tools are present;
# otherwise the corresponding subset is reported SKIPPED and the suite
# runs with its normal skip semantics.
set -u

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

declare -a SUMMARY=()
FAILED=0

note() { printf '%s\n' "$*"; }
header() { printf '\n===== %s =====\n' "$*"; }

# record <gate> <PASS|SKIPPED|FAIL>
record() {
  SUMMARY+=("$1: $2")
  if [ "$2" = "FAIL" ]; then FAILED=1; fi
}

# loud_skip <gate> <reason...> — prints a bordered SKIPPED block.
loud_skip() {
  local gate="$1"; shift
  printf '\n!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!\n'
  printf 'SKIPPED: %s\n' "$gate"
  printf '%s\n' "$@"
  printf '!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!\n'
}

have() { command -v "$1" >/dev/null 2>&1; }

if ! have pnpm; then
  printf 'ERROR: pnpm is not on PATH (repo pins pnpm@11.24.0).\n' >&2
  exit 2
fi

# ---------------------------------------------------------------- 1. Tests
header "GATE 1/7: Tests & typecheck"
GATE1_FAIL=0

# Orchestrator: clean dist first (a stale dist across branch switches
# fabricates failures), then build (which is also its typecheck).
rm -rf packages/orchestrator/dist
if ! pnpm --filter @vow/orchestrator build; then GATE1_FAIL=1; fi

# Binary-gated test subsets: mirror CI's REQUIRED flags only when the
# tools are actually installed; otherwise say so loudly.
if have helm && have mkcert; then
  export VOW_BINARY_REQUIRED=1
else
  loud_skip "helm/mkcert-gated orchestrator tests" \
    "helm and/or mkcert are not installed. CI installs both and runs" \
    "with VOW_BINARY_REQUIRED=1, which turns a missing binary into a" \
    "suite failure instead of a skip. Locally those tests skip."
fi
if have yq && have envsubst; then
  export VOW_PARITY_REQUIRED=1
else
  loud_skip "bash<->TS parity tests requiring yq/envsubst" \
    "yq and/or envsubst are not installed. CI installs both and runs" \
    "with VOW_PARITY_REQUIRED=1, which turns a missing tool into a" \
    "parity failure instead of a skip. Locally those tests skip."
fi
if ! pnpm --filter @vow/orchestrator test; then GATE1_FAIL=1; fi

if ! pnpm --filter @vow/web test; then GATE1_FAIL=1; fi

if ! pnpm --filter @vow/ink build; then GATE1_FAIL=1; fi
if ! pnpm --filter @vow/ink test; then GATE1_FAIL=1; fi

if ! pnpm --filter @vow/web typecheck; then GATE1_FAIL=1; fi
if ! pnpm --filter @vow/ink typecheck; then GATE1_FAIL=1; fi
if ! pnpm --filter @vow/githubio typecheck; then GATE1_FAIL=1; fi

# E4: the githubio base-path test ran nowhere (not in any CI job, not
# here) — it pins the asset-prefix contract a wrong GITHUBIO_BASE_PATH
# breaks, silently, on Pages.
if ! pnpm --filter @vow/githubio test; then GATE1_FAIL=1; fi

if [ "$GATE1_FAIL" -eq 0 ]; then record "Tests & typecheck" "PASS"; else record "Tests & typecheck" "FAIL"; fi

# ------------------------------------------------------- 2. Production build
header "GATE 2/7: Production build"
GATE2_FAIL=0
if ! pnpm build; then GATE2_FAIL=1; fi
if have docker; then
  if ! docker build -t vow-web:ci .; then GATE2_FAIL=1; fi
  # Compose smoke (E4, mirrors the CI build job): boot the image under
  # the repo's docker-compose.yaml and probe GET /api/apps — 200 plus a
  # non-empty catalog with at least one deployable app. Plain
  # `docker run` + polling `/` passes on an image whose deploy paths and
  # compose mounts are broken; this probe fails on the pre-fix shape
  # (E2: .env mounted as a directory -> EISDIR -> 500; E1: no argo/ or
  # charts/ trees -> every app deployable:false). E3 (missing binaries)
  # is not covered — /api/apps shells out to nothing.
  if docker compose version >/dev/null 2>&1 && have curl; then
    SMOKE_FAIL=0
    compose_cleanup() {
      docker compose down >/dev/null 2>&1 || true
      # Compose's short-syntax mounts create host directories for
      # missing files (E2). Remove only directories Docker may have
      # created — never a real file.
      for p in .env .env.enabler .secrets .argo_overrides; do
        if [ -d "$p" ]; then rm -rf "$p"; fi
      done
    }
    # E2 long-syntax binds fail fast (create_host_path: false) when
    # .env / .env.enabler do not exist. Create them from the examples
    # first, but only when absent: never clobber a real file (check.sh
    # runs on developer machines too). This is the README's documented
    # pre-step.
    [ -f .env ] || cp src/example.env .env
    [ -f .env.enabler ] || cp src/example.env.enabler .env.enabler
    if docker compose up -d --build; then
      ok=""
      for i in $(seq 1 60); do
        if ! docker inspect -f '{{.State.Running}}' vow-control-plane 2>/dev/null | grep -q '^true$'; then
          note "compose container is no longer running on attempt $i"
          break
        fi
        code=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3000/ || true)
        case "$code" in
          200|301|302|303|307|308|401) ok=1; note "app answered HTTP $code on attempt $i"; break ;;
        esac
        sleep 2
      done
      docker logs vow-control-plane || true
      if [ -z "$ok" ]; then SMOKE_FAIL=1; fi
      if [ "$SMOKE_FAIL" -eq 0 ]; then
        apps_code=$(curl -s -o /tmp/vow-apps.json -w '%{http_code}' http://127.0.0.1:3000/api/apps)
        note "GET /api/apps answered HTTP $apps_code"
        if [ "$apps_code" != "200" ]; then
          head -c 2000 /tmp/vow-apps.json 2>/dev/null || true; echo
          SMOKE_FAIL=1
        elif ! node --input-type=module -e '
          import fs from "node:fs";
          const body = JSON.parse(fs.readFileSync("/tmp/vow-apps.json", "utf8"));
          if (!Array.isArray(body.apps) || body.apps.length === 0) {
            throw new Error("GET /api/apps returned an empty apps catalog");
          }
          const deployable = body.apps.filter((a) => a.deployable === true);
          console.log("catalog apps: " + body.apps.length + ", deployable: " + deployable.length);
          if (deployable.length === 0) {
            throw new Error("no catalog app is deployable: argo/ and charts/ data trees are missing from the image or mounts (E1)");
          }
        '; then
          SMOKE_FAIL=1
        fi
      fi
    else
      SMOKE_FAIL=1
    fi
    compose_cleanup
    if [ "$SMOKE_FAIL" -ne 0 ]; then GATE2_FAIL=1; fi
  else
    loud_skip "Docker compose smoke test (part of the CI Production build job)" \
      "docker compose or curl is not installed. CI boots the image with" \
      "'docker compose up' and probes GET /api/apps (200, non-empty" \
      "catalog, at least one deployable app). The image build above is" \
      "the gate that ran locally."
  fi
else
  loud_skip "Docker image build (part of the CI Production build job)" \
    "docker is not installed. CI builds the image and boots it under" \
    "compose (node version assertion, non-root uid assertion, HTTP" \
    "smoke + /api/apps catalog probe). The pnpm build above is the" \
    "gate that ran locally."
fi
if [ "$GATE2_FAIL" -eq 0 ]; then record "Production build" "PASS"; else record "Production build" "FAIL"; fi

# ------------------------------------------------------------------- 3. Lint
header "GATE 3/7: Lint"
if pnpm -r lint; then record "Lint" "PASS"; else record "Lint" "FAIL"; fi

# -------------------------------------------------------------- 4. ShellCheck
header "GATE 4/7: ShellCheck"
GATE4_FAIL=0
if have shellcheck; then
  if ! shellcheck --severity=error src/*.bash src/*.sh up bin/vow; then GATE4_FAIL=1; fi
  # Warning budget: CI's exact invocation and budget file. The count
  # may only shrink; lower the budget file in the same PR that lowers
  # the count (Plan II §6.2).
  count=$(shellcheck --severity=warning --format=gcc src/*.bash src/*.sh up bin/vow | grep -cE ': (warning|error):' || true)
  budget=$(cat .github/shellcheck-warning-budget.txt)
  note "ShellCheck warnings: ${count} (budget: ${budget})"
  if [ "${count}" -gt "${budget}" ]; then
    note "ERROR: ShellCheck warning count ${count} exceeds budget ${budget}"
    GATE4_FAIL=1
  fi
else
  loud_skip "ShellCheck gate" \
    "shellcheck is not installed. CI installs ShellCheck 0.10.0 and" \
    "gates on error severity plus the warning budget in" \
    ".github/shellcheck-warning-budget.txt. Nothing was checked."
  record "ShellCheck" "SKIPPED"
fi
if [ "$GATE4_FAIL" -eq 0 ] && have shellcheck; then record "ShellCheck" "PASS"; fi
if [ "$GATE4_FAIL" -ne 0 ]; then record "ShellCheck" "FAIL"; fi

# ------------------------------------------------------------ 5. Shell tests
header "GATE 5/7: Shell tests"
if bash scripts/tests/run.sh; then record "Shell tests" "PASS"; else record "Shell tests" "FAIL"; fi

# ----------------------------------------------------------- 6. Secrets scan
header "GATE 6/7: Secrets scan"
if have gitleaks; then
  # Mirror CI's range: the PR change range when a base exists, else the
  # last commit (CI's push fallback). Config auto-loads from the repo
  # root .gitleaks.toml, which documents the audited allowlist.
  if git rev-parse --verify --quiet origin/main >/dev/null && [ "$(git rev-parse HEAD)" != "$(git rev-parse origin/main)" ]; then
    RANGE="origin/main..HEAD"
  else
    RANGE="-n 1"
  fi
  note "Scanning range: ${RANGE}"
  if gitleaks git --redact --log-opts="$RANGE" .; then record "Secrets scan" "PASS"; else record "Secrets scan" "FAIL"; fi
else
  loud_skip "Secrets scan gate" \
    "gitleaks is not installed. CI installs gitleaks 8.28.0 and scans" \
    "the change range with --redact. Nothing was scanned."
  record "Secrets scan" "SKIPPED"
fi

# ------------------------------------------------------- 7. Analyze (CodeQL)
header "GATE 7/7: Analyze (CodeQL)"
loud_skip "CodeQL analysis" \
  "CodeQL runs on GitHub Actions only (the Analyze jobs); there is no" \
  "local equivalent this script can run. This gate is always SKIPPED" \
  "locally and is judged by CI."
record "Analyze (CodeQL)" "SKIPPED"

# ------------------------------------------------------------------ Summary
header "CHECK SUMMARY"
for row in "${SUMMARY[@]}"; do printf '  %s\n' "$row"; done
if [ "$FAILED" -eq 0 ]; then
  printf '\nRESULT: PASS (skipped gates listed above ran nowhere)\n'
  exit 0
else
  printf '\nRESULT: FAIL — see the failed gate(s) above\n'
  exit 1
fi
