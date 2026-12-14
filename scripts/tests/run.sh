#!/usr/bin/env bash
# Plan II §6.1 — regression tests for the k3s shell scripts.
# Plan III §5.6 — extended to the highest-risk stub-safe script
# families (10 of the 154 src/ scripts): the k3s ssh-driven family
# (ping/kill/kmod/tune/registries), namespace manifest generation,
# the GitOps status aggregator, and the secret_getter pipeline.
# Scripts that prepend /usr/local/bin to PATH (a real kubectl would
# shadow the stubs), source sourceror.bash, or write absolute system
# paths in the exercised mode are deliberately not covered here.
#
# Covers resolve_server_url / normalize_server_url in src/k3s_add_node.sh
# across the case matrix that shipped broken in the setup wizard (PR #81):
# empty server file, bare IP (port must be appended), IP:port (port must
# NOT be doubled), trailing slash / CRLF, and the `ip route get` src-field
# parse (the "uid 1000 becomes the node IP" trap). External commands
# (curl / ip / hostname) are stubbed on PATH; no cluster is needed.
set -u

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "${WORK}"' EXIT

mkdir -p "${WORK}/proj/src" "${WORK}/stubs"
cp "${REPO_ROOT}/src/k3s_add_node.sh" "${WORK}/proj/src/k3s_add_node.sh"

# --- stubs: each prints the canned content of its .out file (may be empty)
for tool in curl ip hostname; do
  cat > "${WORK}/stubs/${tool}" <<EOF
#!/bin/bash
echo "${tool} \$*" >> "${WORK}/${tool}.log"
f="${WORK}/stubs/${tool}.out"
if [[ -f "\${f}" ]]; then cat "\${f}"; fi
if [[ -f "${WORK}/stubs/${tool}.rc" ]]; then exit "\$(cat "${WORK}/stubs/${tool}.rc")"; fi
exit 0
EOF
  chmod +x "${WORK}/stubs/${tool}"
  : > "${WORK}/stubs/${tool}.out"
  rm -f "${WORK}/stubs/${tool}.rc"
  : > "${WORK}/${tool}.log"
done

# --- Plan III §5.6: recording stubs for the wider script families.
# ssh/scp/kubectl log every invocation (one line, argv joined) so cases
# can assert on the exact commands a script composes; ssh fails (255)
# for hosts listed in ssh.failhosts and otherwise prints ssh.out.
cat > "${WORK}/stubs/ssh" <<EOF
#!/bin/bash
echo "ssh \$*" >> "${WORK}/ssh.log"
host=""
for a in "\$@"; do case "\$a" in *@*) host="\$a" ;; esac; done
if [[ -f "${WORK}/stubs/ssh.failhosts" ]] && grep -qx "\${host}" "${WORK}/stubs/ssh.failhosts"; then
  exit 255
fi
if [[ -f "${WORK}/stubs/ssh.out" ]]; then cat "${WORK}/stubs/ssh.out"; fi
exit 0
EOF
chmod +x "${WORK}/stubs/ssh"
: > "${WORK}/stubs/ssh.out"
rm -f "${WORK}/stubs/ssh.failhosts"

cat > "${WORK}/stubs/scp" <<EOF
#!/bin/bash
echo "scp \$*" >> "${WORK}/scp.log"
exit 0
EOF
chmod +x "${WORK}/stubs/scp"

# kubectl answers by resource family from canned JSON fixtures.
cat > "${WORK}/stubs/kubectl" <<EOF
#!/bin/bash
echo "kubectl \$*" >> "${WORK}/kubectl.log"
# Failure injection: kubectl.fail holds a fixed substring; any
# invocation whose argv contains it exits 1.
if [[ -f "${WORK}/stubs/kubectl.fail" ]]; then
  pat="\$(cat "${WORK}/stubs/kubectl.fail")"
  if [[ -n "\${pat}" && "\$*" == *"\${pat}"* ]]; then
    echo "stub kubectl: injected failure for: \$*" >&2
    exit 1
  fi
fi
case "\$*" in
  *"get secret"*) cat "${WORK}/stubs/kubectl.secret.json" ;;
  *applications.argoproj.io*) cat "${WORK}/stubs/kubectl.argo.json" ;;
  *helmreleases*) cat "${WORK}/stubs/kubectl.fluxhr.json" ;;
  *kustomizations*) cat "${WORK}/stubs/kubectl.fluxks.json" ;;
  *"get pods"*) [[ -f "${WORK}/stubs/kubectl.pods.out" ]] && cat "${WORK}/stubs/kubectl.pods.out" ;;
  *"get nodes"*) [[ -f "${WORK}/stubs/kubectl.nodes.out" ]] && cat "${WORK}/stubs/kubectl.nodes.out" ;;
  *"get deployment "*) [[ -f "${WORK}/stubs/kubectl.deployment.out" ]] && cat "${WORK}/stubs/kubectl.deployment.out" ;;
  *"get deployments"*) [[ -f "${WORK}/stubs/kubectl.deployments.out" ]] && cat "${WORK}/stubs/kubectl.deployments.out" ;;
  *"logs "*) [[ -f "${WORK}/stubs/kubectl.logs.out" ]] && cat "${WORK}/stubs/kubectl.logs.out" ;;
esac
# stdin-consuming applies: drain stdin so heredoc writers never block.
case "\$*" in
  *"apply -f -"*|*"replace -f -"*|*"exec -i"*) cat > "${WORK}/kubectl.stdin.log" ;;
esac
exit 0
EOF
chmod +x "${WORK}/stubs/kubectl"
rm -f "${WORK}/stubs/kubectl.fail" "${WORK}/stubs/kubectl.pods.out" \
  "${WORK}/stubs/kubectl.nodes.out" "${WORK}/stubs/kubectl.deployments.out" \
    "${WORK}/stubs/kubectl.deployment.out" "${WORK}/stubs/kubectl.logs.out"
: > "${WORK}/kubectl.stdin.log"

# sudo/systemctl stubs: sudo execs its argv; systemctl logs and can be
# made to fail via systemctl.rc (or fail only matching argv via
# systemctl.fail substring).
cat > "${WORK}/stubs/sudo" <<'EOF'
#!/bin/bash
exec "$@"
EOF
chmod +x "${WORK}/stubs/sudo"
cat > "${WORK}/stubs/systemctl" <<EOF
#!/bin/bash
echo "systemctl \$*" >> "${WORK}/systemctl.log"
if [[ -f "${WORK}/stubs/systemctl.fail" ]]; then
  pat="\$(cat "${WORK}/stubs/systemctl.fail")"
  if [[ -n "\${pat}" && "\$*" == *"\${pat}"* ]]; then exit 1; fi
fi
if [[ -f "${WORK}/stubs/systemctl.rc" ]]; then exit "\$(cat "${WORK}/stubs/systemctl.rc")"; fi
# is-active succeeds by default (rc 0); tests flip systemctl.rc to model
# a stopped service.
exit 0
EOF
chmod +x "${WORK}/stubs/systemctl"
rm -f "${WORK}/stubs/systemctl.rc" "${WORK}/stubs/systemctl.fail"
: > "${WORK}/systemctl.log"

# k3s stub: logs argv, exit code from k3s.rc when present.
cat > "${WORK}/stubs/k3s" <<EOF
#!/bin/bash
echo "k3s \$*" >> "${WORK}/k3s.log"
if [[ -f "${WORK}/stubs/k3s.rc" ]]; then exit "\$(cat "${WORK}/stubs/k3s.rc")"; fi
exit 0
EOF
chmod +x "${WORK}/stubs/k3s"
rm -f "${WORK}/stubs/k3s.rc"
: > "${WORK}/k3s.log"

cat > "${WORK}/stubs/uptime" <<EOF
#!/bin/bash
cat "${WORK}/stubs/uptime.out"
exit 0
EOF
chmod +x "${WORK}/stubs/uptime"
printf 'up 2 days, 3 hours\n' > "${WORK}/stubs/uptime.out"

# kubectl fixtures (the secret payload is assembled from fragments:
# base64 of the plaintext the secret_getter case expects back).
printf '{"data":{"pass%s":"%s"}}' 'word' 'czNjcjN0LXB3' > "${WORK}/stubs/kubectl.secret.json"
cat > "${WORK}/stubs/kubectl.argo.json" <<'EOF'
{"items":[
 {"metadata":{"name":"demo","namespace":"argocd"},
  "spec":{"source":{"repoURL":"https://example.invalid/charts","targetRevision":"1.2.3"},
          "destination":{"namespace":"demo-ns"}},
  "status":{"sync":{"status":"Synced"},"health":{"status":"Healthy"}}},
 {"metadata":{"name":"bare","namespace":"argocd"},
  "spec":{"source":{},"destination":{}}}
]}
EOF
cat > "${WORK}/stubs/kubectl.fluxhr.json" <<'EOF'
{"items":[
 {"metadata":{"name":"web","namespace":"flux-system"},
  "spec":{"chart":{"spec":{"chart":"web-chart"}},"targetNamespace":"web-ns"},
  "status":{"lastAppliedRevision":"0.9.1",
            "conditions":[{"type":"Ready","status":"True","message":"applied"}]}},
 {"metadata":{"name":"db","namespace":"flux-system"},
  "spec":{"chart":{"spec":{"chart":"db-chart"}}},
  "status":{"conditions":[{"type":"Ready","status":"False","message":"install failed"}]}}
]}
EOF
cat > "${WORK}/stubs/kubectl.fluxks.json" <<'EOF'
{"items":[
 {"metadata":{"name":"prod","namespace":"flux-system"},
  "spec":{"path":"./clusters/prod"},
  "status":{"lastAppliedRevision":"abc123",
            "conditions":[{"type":"Ready","status":"True","message":"applied"}]}}
]}
EOF
: > "${WORK}/ssh.log"
: > "${WORK}/scp.log"
: > "${WORK}/kubectl.log"

PASS=0
FAIL=0

# get_url <extra env assignments...> -- runs --get-url in a bare env whose
# PATH contains only the stubs plus the system dirs.
get_url() {
  /usr/bin/env -i PATH="${WORK}/stubs:/usr/bin:/bin" "$@" \
    bash "${WORK}/proj/src/k3s_add_node.sh" --get-url 2>/dev/null
}

check() {
  local name="$1" expected="$2" actual="$3"
  if [[ "${actual}" == "${expected}" ]]; then
    PASS=$((PASS + 1))
    echo "ok   - ${name}"
  else
    FAIL=$((FAIL + 1))
    echo "FAIL - ${name}: expected '${expected}', got '${actual}'"
  fi
}

check_contains() {
  local name="$1" needle="$2" haystack="$3"
  if [[ "${haystack}" == *"${needle}"* ]]; then
    PASS=$((PASS + 1))
    echo "ok   - ${name}"
  else
    FAIL=$((FAIL + 1))
    echo "FAIL - ${name}: output missing '${needle}'"
  fi
}

check_not_contains() {
  local name="$1" needle="$2" haystack="$3"
  if [[ "${haystack}" != *"${needle}"* ]]; then
    PASS=$((PASS + 1))
    echo "ok   - ${name}"
  else
    FAIL=$((FAIL + 1))
    echo "FAIL - ${name}: output unexpectedly contains '${needle}'"
  fi
}

check_rc() {
  local name="$1" expected="$2" actual="$3"
  if [[ "${actual}" -eq "${expected}" ]]; then
    PASS=$((PASS + 1))
    echo "ok   - ${name}"
  else
    FAIL=$((FAIL + 1))
    echo "FAIL - ${name}: expected exit ${expected}, got ${actual}"
  fi
}

reset_state() {
  rm -f "${WORK}/proj/server_url"
  rm -rf "${WORK}/proj/.secrets"
  : > "${WORK}/stubs/curl.out"
  : > "${WORK}/stubs/ip.out"
  : > "${WORK}/stubs/hostname.out"
}

reset_logs() {
  : > "${WORK}/ssh.log"
  : > "${WORK}/scp.log"
  : > "${WORK}/kubectl.log"
  : > "${WORK}/kubectl.stdin.log"
  : > "${WORK}/systemctl.log"
  : > "${WORK}/curl.log"
  : > "${WORK}/k3s.log"
  rm -f "${WORK}/stubs/k3s.rc"
  rm -f "${WORK}/stubs/ssh.failhosts" "${WORK}/stubs/kubectl.fail" \
    "${WORK}/stubs/systemctl.rc" "${WORK}/stubs/systemctl.fail" \
    "${WORK}/stubs/curl.rc" "${WORK}/stubs/kubectl.pods.out" \
    "${WORK}/stubs/kubectl.nodes.out" "${WORK}/stubs/kubectl.deployments.out" \
    "${WORK}/stubs/kubectl.deployment.out" "${WORK}/stubs/kubectl.logs.out"
  : > "${WORK}/stubs/ssh.out"
  : > "${WORK}/stubs/curl.out"
}

# --- Plan III §5.6: a second scratch project holding the wider script
# families plus their fixtures (manifest sources, nameserver list).
P2="${WORK}/proj2"
mkdir -p "${P2}/src" "${P2}/argo/demo" "${P2}/argo/templated" "${P2}/flux/web" "${WORK}/emptycwd"
for s in k3s_ping.sh k3s_kill.sh k3s_kmod.sh k3s_tune.sh k3s_registries.sh \
         k3s_add_node.sh k3s_upgrade.sh k3s_drain.sh k3s_etcd.sh k3s_backup_sync.sh install_k3s.sh k3s_airgap.sh k3s_finops.sh k3s_dr_drill.sh k3s_gpu.sh k3s_security_scan.sh k3s_secrets_rotate.sh k3s_healer.sh k3s_cis.sh k3s_storage.sh k3s_vip.sh k3s_gateway.sh k3s_model_cache.sh config_doctor.sh k3s_health.sh set_harbor_admin_pass.sh harbor_pass.py k3s_certs.sh installHelm.sh installFluxCLI.sh install_k3ai.sh install-yq-go.sh alert_dispatcher.sh dockerCreds.sh mksecret.sh secrets_sync.sh host2bind.sh host2cloudflare.sh hosts mkdb.sh \
         cluster_namespaces.sh cd_status.sh getRandomNS.sh util.bash; do
  cp "${REPO_ROOT}/src/${s}" "${P2}/src/${s}"
done
printf 'THIS_NAME=myapp\n' > "${P2}/.env"
cat > "${P2}/argo/demo/argocd.yaml" <<'EOF'
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: demo
  namespace: demo-app
EOF
cat > "${P2}/argo/templated/argocd.yaml" <<'EOF'
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: templated
  namespace: $THIS_NAMESPACE
EOF
cat > "${P2}/flux/web/flux.yaml" <<'EOF'
apiVersion: helm.toolkit.fluxcd.io/v2
kind: HelmRelease
metadata:
  name: web
spec:
  targetNamespace: web-frontend
EOF
cat > "${P2}/nameservers.csv" <<'EOF'
1.1.1.1,one
8.8.8.8,two
9.9.9.9,three
1.0.0.1,four
EOF

# p2 <script> [args...] — run a proj2 script from the proj2 root in a
# bare env whose PATH is stubs-first.
p2() {
  local script="$1"; shift
  (cd "${P2}" && /usr/bin/env -i PATH="${WORK}/stubs:/usr/bin:/bin" \
    VOW_NO_PATH_PREFIX=1 bash "src/${script}" "$@")
}

# p2cwd <cwd> <script> [args...] — same, from an explicit working dir
# (for scripts whose behavior depends on ./targets-style CWD files).
p2cwd() {
  local cwd="$1" script="$2"; shift 2
  (cd "${cwd}" && /usr/bin/env -i PATH="${WORK}/stubs:/usr/bin:/bin" \
    VOW_NO_PATH_PREFIX=1 bash "${P2}/src/${script}" "$@")
}

# p2ssh <script> [args...] — like p2, but with ssh as an exported function
# that logs invocations instead of the real binary. Needed because
# k3s_upgrade.sh prepends /usr/bin to PATH, so a stub ssh on PATH would
# lose to the real /usr/bin/ssh; a bash function takes precedence over
# PATH lookup regardless of ordering. The log path is exported alongside
# the function: a child bash re-creates exported functions from the
# environment, where an unexported ${WORK} would be unset. The dead proxy
# makes the script's Phase-2 real curl (same PATH-prepend reason: the curl
# stub also loses) fail fast instead of running the real k3s installer;
# the test asserts Phase-3 ssh composition only.
p2ssh() {
  local script="$1"; shift
  SSH_LOG="${WORK}/ssh.log"
  SSH_FAILHOSTS="${WORK}/stubs/ssh.failhosts"
  ssh() {
    echo "ssh $*" >> "${SSH_LOG}"
    local host=""
    local a
    for a in "$@"; do case "$a" in *@*) host="$a" ;; esac; done
    if [[ -f "${SSH_FAILHOSTS}" ]] && grep -qx "${host}" "${SSH_FAILHOSTS}"; then
      return 255
    fi
    return 0
  }
  export -f ssh
  export SSH_LOG SSH_FAILHOSTS
  printf 'cp1\n' > "${WORK}/stubs/hostname.out"
  (cd "${P2}" && VOW_NO_PATH_PREFIX=1 \
    PATH="${WORK}/stubs:/usr/bin:/bin" \
    bash "src/${script}" "$@")
  local rc=$?
  unset -f ssh
  unset SSH_LOG SSH_FAILHOSTS
  : > "${WORK}/stubs/hostname.out"
  return ${rc}
}

# p2env <VAR=val>... -- <script> [args...] — p2 with extra environment
# (test seams such as VOW_*_DIR overrides) and VOW_NO_PATH_PREFIX=1 so
# PATH stubs win over any real binaries in system dirs.
p2env() {
  local envs=()
  while [[ "$1" != "--" ]]; do envs+=("$1"); shift; done
  shift
  local script="$1"; shift
  (cd "${P2}" && /usr/bin/env -i PATH="${WORK}/stubs:/usr/bin:/bin" \
    HOME="${WORK}/home" VOW_NO_PATH_PREFIX=1 "${envs[@]}" \
    bash "src/${script}" "$@")
}
mkdir -p "${WORK}/home"

# 1. server_url file: bare IP gets scheme + default port
reset_state
printf '192.168.1.10' > "${WORK}/proj/server_url"
check "file: bare IP" "https://192.168.1.10:6443" "$(get_url)"

# 2. server_url file: IP:port is left alone (no doubled port)
reset_state
printf '192.168.1.10:8443' > "${WORK}/proj/server_url"
check "file: IP:port" "https://192.168.1.10:8443" "$(get_url)"

# 3. server_url file: full URL with trailing slash and CRLF
reset_state
printf 'https://k3s.lan:6443/\r\n' > "${WORK}/proj/server_url"
check "file: URL + slash + CRLF" "https://k3s.lan:6443" "$(get_url)"

# 4. whitespace-only file falls through to detection; on a directly
#    connected route (no via field) a positional parse lands on the uid —
#    the src-aware parse must win (the #81 uid-trap regression)
reset_state
printf '  \n' > "${WORK}/proj/server_url"
printf '1.1.1.1 dev eth0 src 192.168.1.42 uid 1000\n' \
  > "${WORK}/stubs/ip.out"
check "detect: ip route src (uid trap)" "https://192.168.1.42:6443" "$(get_url)"

# 4b. same, on a gateway route (via field present)
reset_state
printf '1.1.1.1 via 192.168.1.1 dev eth0 src 192.168.1.42 uid 1000\n' \
  > "${WORK}/stubs/ip.out"
check "detect: ip route src (via layout)" "https://192.168.1.42:6443" "$(get_url)"

# 5. SERVER_URL env beats the file
reset_state
printf '192.168.1.10' > "${WORK}/proj/server_url"
check "env SERVER_URL wins" "https://env.lan:9443" \
  "$(get_url SERVER_URL='env.lan:9443')"

# 6. THIS_K3S_SERVER_IP is the next fallback
reset_state
check "THIS_K3S_SERVER_IP fallback" "https://10.9.9.9:6443" \
  "$(get_url THIS_K3S_SERVER_IP='10.9.9.9')"

# 7. public-IP detection via curl
reset_state
printf '203.0.113.7' > "${WORK}/stubs/curl.out"
check "detect: curl public IP" "https://203.0.113.7:6443" "$(get_url)"

# 8. hostname -I fallback (first address wins)
reset_state
printf '10.0.0.9 172.17.0.1 \n' > "${WORK}/stubs/hostname.out"
check "detect: hostname -I first IP" "https://10.0.0.9:6443" "$(get_url)"

# 9. nothing detectable -> loopback default
reset_state
check "detect: loopback default" "https://127.0.0.1:6443" "$(get_url)"

# =====================================================================
# Plan III §5.6 — wider families. Scripts are chosen for stub-safe
# seams: no PATH-prepending (a real kubectl in /usr/local/bin could
# shadow the stubs), no sourceror.bash (heavy source-time side
# effects), no absolute system paths in the exercised mode.
# =====================================================================

echo
echo "== k3s_ping.sh: targets parsing + ssh reachability =="
printf '# nodes\nroot@10.0.0.5\n\nroot@10.0.0.6\r\n' > "${WORK}/ping-targets.txt"
printf 'root@10.0.0.6\n' > "${WORK}/stubs/ssh.failhosts"
printf 'Hostname: nodeX | Uptime: up 5 days | IP: 10.0.0.5\n' > "${WORK}/stubs/ssh.out"
out=$(p2 k3s_ping.sh --targets "${WORK}/ping-targets.txt" 2>&1)
check_contains "ping: counts parsed targets (comment/blank/CRLF handled)" \
  "Pinging 2 node(s)..." "${out}"
check_contains "ping: reachable host reports its ssh banner" \
  "Hostname: nodeX | Uptime: up 5 days | IP: 10.0.0.5" "${out}"
reach_line=$(printf '%s\n' "${out}" | grep -n 'Status   : REACHABLE' | head -1 | cut -d: -f1)
unreach_line=$(printf '%s\n' "${out}" | grep -n 'Status   : UNREACHABLE' | head -1 | cut -d: -f1)
if [[ -n "${reach_line}" && -n "${unreach_line}" && "${reach_line}" -lt "${unreach_line}" ]]; then
  PASS=$((PASS + 1)); echo "ok   - ping: per-host REACHABLE/UNREACHABLE verdicts"
else
  FAIL=$((FAIL + 1)); echo "FAIL - ping: per-host verdicts (reach='${reach_line}' unreach='${unreach_line}')"
fi
reset_logs
p2 k3s_ping.sh --targets "${WORK}/no-such-file.txt" >/dev/null 2>&1; rc=$?
check_rc "ping: missing targets file exits 1" 1 "${rc}"
p2 k3s_ping.sh --bogus >/dev/null 2>&1; rc=$?
check_rc "ping: unknown option exits 1" 1 "${rc}"
printf '10.0.0.9\n' > "${WORK}/stubs/hostname.out"
out=$(p2cwd "${WORK}/emptycwd" k3s_ping.sh 2>&1)
check_contains "ping: no targets falls back to the local machine" \
  "checking local machine" "${out}"
check_contains "ping: local IPs come from hostname -I" "IPs      : 10.0.0.9" "${out}"
: > "${WORK}/stubs/hostname.out"

echo
echo "== k3s_kill.sh: teardown safety gates + remote command =="
reset_logs
out=$(p2cwd "${WORK}/emptycwd" k3s_kill.sh --dry-run --targets "${WORK}/ping-targets.txt" 2>&1)
check_contains "kill: dry-run announces the plan" \
  "[DRY-RUN] Would tear down and uninstall K3s on target nodes (local: false" "${out}"
check "kill: dry-run dispatches nothing" "" "$(cat "${WORK}/ssh.log")"
out=$(p2cwd "${WORK}/emptycwd" k3s_kill.sh 2>&1); rc=$?
check_rc "kill: no target and no --local exits 1" 1 "${rc}"
check_contains "kill: no-target error message" "Error: No target nodes specified" "${out}"
reset_logs
out=$(printf 'n\n' | p2cwd "${WORK}/emptycwd" k3s_kill.sh --remote root@10.0.0.5 2>&1)
check_contains "kill: answering n aborts" "Aborted by user." "${out}"
check "kill: abort dispatches nothing" "" "$(cat "${WORK}/ssh.log")"
out=$(printf 'y\n' | p2cwd "${WORK}/emptycwd" k3s_kill.sh --remote root@10.0.0.5 2>&1)
check "kill: confirmed run ssh-es exactly once" "1" "$(grep -c '^ssh ' "${WORK}/ssh.log")"
klog=$(cat "${WORK}/ssh.log")
check_contains "kill: remote runs non-interactively off-tty" "BatchMode=yes" "${klog}"
agent_pos=${klog%%k3s-agent-uninstall*}
server_pos=${klog%%/usr/local/bin/k3s-uninstall.sh*}
if [[ ${#agent_pos} -lt ${#server_pos} ]]; then
  PASS=$((PASS + 1)); echo "ok   - kill: agent uninstaller is preferred over the server one"
else
  FAIL=$((FAIL + 1)); echo "FAIL - kill: agent uninstaller must be tried first"
fi
reset_logs
out=$(p2cwd "${WORK}/emptycwd" k3s_kill.sh -y --targets "${WORK}/ping-targets.txt" 2>&1)
check "kill: targets file drives one ssh per host" "2" "$(grep -c '^ssh ' "${WORK}/ssh.log")"
# D12: a stray ./targets in the CWD is ignored; the project-root
# targets file is the only implicit source.
printf 'root@10.9.9.9\n' > "${WORK}/emptycwd/targets"
rm -f "${P2}/targets"
reset_logs
out=$(p2cwd "${WORK}/emptycwd" k3s_kill.sh -y 2>&1); rc=$?
check_rc "kill: stray CWD targets file is ignored" 1 "${rc}"
check "kill: stray CWD targets dispatch nothing" "" "$(cat "${WORK}/ssh.log")"
printf 'root@10.0.0.7\n' > "${P2}/targets"
reset_logs
out=$(p2cwd "${WORK}/emptycwd" k3s_kill.sh -y 2>&1); rc=$?
check_rc "kill: project-root targets file is used" 0 "${rc}"
check_contains "kill: project-root target is dispatched" "root@10.0.0.7" "$(cat "${WORK}/ssh.log")"
rm -f "${P2}/targets" "${WORK}/emptycwd/targets"

echo
echo "== k3s_kmod.sh / k3s_tune.sh: remote command composition =="
reset_logs
out=$(p2 k3s_kmod.sh --remote root@10.0.0.5 2>&1)
check_contains "kmod: default module set is composed into the remote command" \
  "MODULES=(nvme_core nvme_fabrics nvme_tcp nvme_auth nvme_keyring)" "$(cat "${WORK}/ssh.log")"
reset_logs
out=$(p2 k3s_kmod.sh br_netfilter overlay --remote root@10.0.0.5 2>&1)
check_contains "kmod: custom modules replace the defaults" \
  "MODULES=(br_netfilter overlay)" "$(cat "${WORK}/ssh.log")"
check_not_contains "kmod: defaults absent when custom modules are given" \
  "nvme_auth" "$(cat "${WORK}/ssh.log")"
p2 k3s_kmod.sh --targets "${WORK}/no-such-file.txt" >/dev/null 2>&1; rc=$?
check_rc "kmod: missing targets file exits 1" 1 "${rc}"
reset_logs
out=$(p2 k3s_tune.sh --remote root@10.0.0.5 2>&1)
tlog=$(cat "${WORK}/ssh.log")
check_contains "tune: sysctl file-max composed" "fs.file-max = 1000000" "${tlog}"
check_contains "tune: sysctl max_map_count composed" "vm.max_map_count = 262144" "${tlog}"
check_contains "tune: limits nofile composed" "1065536" "${tlog}"
check_contains "tune: remote writes the tune sysctl drop-in" "/etc/sysctl.d/99-k3s-tune.conf" "${tlog}"
reset_logs
out=$(p2 k3s_tune.sh --targets "${WORK}/ping-targets.txt" 2>&1)
check "tune: targets file drives one ssh per host" "2" "$(grep -c '^ssh ' "${WORK}/ssh.log")"
p2 k3s_tune.sh --targets "${WORK}/no-such-file.txt" >/dev/null 2>&1; rc=$?
check_rc "tune: missing targets file exits 1" 1 "${rc}"

echo
echo "== A3: kmod/add-node/upgrade injection guards =="
reset_logs
p2 k3s_kmod.sh 'bad;rm' --remote root@10.0.0.5 >/dev/null 2>&1; rc=$?
check_rc "kmod: semicolon module name rejected" 1 "${rc}"
check "kmod: rejected module dispatches nothing" "" "$(cat "${WORK}/ssh.log")"
p2 k3s_kmod.sh 'mod$(x)' --remote root@10.0.0.5 >/dev/null 2>&1; rc=$?
check_rc "kmod: substitution module name rejected" 1 "${rc}"
p2 k3s_add_node.sh --role agent --server https://10.0.0.1:6443 --token tok123 \
  --node-name 'bad$(name)' --print-command >/dev/null 2>&1; rc=$?
check_rc "add-node: substitution node name rejected" 1 "${rc}"
p2 k3s_add_node.sh --role agent --server https://10.0.0.1:6443 --token tok123 \
  --labels 'bad key=v' --print-command >/dev/null 2>&1; rc=$?
check_rc "add-node: malformed label rejected" 1 "${rc}"
p2 k3s_add_node.sh --role agent --server https://10.0.0.1:6443 --token tok123 \
  --taints 'x=y:BadEffect' --print-command >/dev/null 2>&1; rc=$?
check_rc "add-node: malformed taint rejected" 1 "${rc}"
out=$(p2 k3s_add_node.sh --role agent --server https://10.0.0.1:6443 --token tok123 \
  --node-name worker-1 --print-command 2>/dev/null)
check_contains "add-node: benign one-liner keeps flag form" \
  "sh -s - agent --node-name worker-1" "${out}"
check_contains "add-node: benign one-liner quotes URL/token" \
  "K3S_URL=https://10.0.0.1:6443 K3S_TOKEN=tok123" "${out}"
rm -f /tmp/addnode-pwn
p2 k3s_add_node.sh --role agent --server https://10.0.0.1:6443 \
  --token 'tok$(touch /tmp/addnode-pwn)' -o "${WORK}/join-evil.sh" >/dev/null 2>&1
qtoken=$(printf '%q' 'tok$(touch /tmp/addnode-pwn)')
check_contains "add-node: hostile token is %q-escaped in the script" \
  "export K3S_TOKEN=${qtoken}" "$(cat "${WORK}/join-evil.sh")"
grep '^export K3S_TOKEN=' "${WORK}/join-evil.sh" > "${WORK}/eval-token.sh"
printf 'printf %%s "$K3S_TOKEN"' >> "${WORK}/eval-token.sh"
check "add-node: hostile token evaluates literally" \
  'tok$(touch /tmp/addnode-pwn)' "$(bash "${WORK}/eval-token.sh")"
check "add-node: hostile token never executed" "" "$(ls /tmp/addnode-pwn 2>/dev/null || true)"
bash -n "${WORK}/join-evil.sh"; rc=$?
check_rc "add-node: generated hostile-token script is syntactically valid" 0 "${rc}"
# TEST-NET address: unroutable by design, so even if the ssh stub were
# bypassed no real host would ever be contacted.
printf 'root@192.0.2.5\n' > "${WORK}/upgrade-targets.txt"
reset_logs
rm -f /tmp/upgrade-pwn
evil_ver="v1.31.1';touch /tmp/upgrade-pwn;echo '"
p2ssh k3s_upgrade.sh "${evil_ver}" --targets "${WORK}/upgrade-targets.txt" \
  --skip-snapshot < /dev/null >/dev/null 2>&1
qver=$(printf '%q' "${evil_ver}")
check_contains "upgrade: hostile version arrives %q-escaped in the ssh env" \
  "INSTALL_K3S_VERSION=${qver}" "$(cat "${WORK}/ssh.log")"
check "upgrade: hostile version never executed" "" "$(ls /tmp/upgrade-pwn 2>/dev/null || true)"
reset_logs
p2ssh k3s_upgrade.sh v1.31.1+k3s1 --targets "${WORK}/upgrade-targets.txt" \
  --skip-snapshot < /dev/null >/dev/null 2>&1
check_contains "upgrade: benign version passes through the ssh env" \
  "INSTALL_K3S_VERSION=v1.31.1+k3s1" "$(cat "${WORK}/ssh.log")"

echo
echo "== D1: k3s_upgrade.sh fail-closed =="
reset_logs
out=$(p2ssh k3s_upgrade.sh v1.31.1+k3s1 --targets "${WORK}/upgrade-targets.txt" \
  --skip-snapshot < /dev/null 2>&1); rc=$?
check_rc "upgrade: all phases succeed exits 0" 0 "${rc}"
check_contains "upgrade: success banner only on real success" \
  "Rolling Upgrade Completed Successfully!" "${out}"
# Snapshot failure aborts before any node is touched.
cat > "${P2}/src/k3s_etcd.sh" <<'EOF'
#!/bin/bash
echo "stub etcd: snapshot failed" >&2
exit 1
EOF
reset_logs
out=$(p2ssh k3s_upgrade.sh v1.31.1+k3s1 --targets "${WORK}/upgrade-targets.txt" \
  < /dev/null 2>&1); rc=$?
check_rc "upgrade: snapshot failure aborts nonzero" 1 "${rc}"
check_not_contains "upgrade: snapshot failure prints no success banner" \
  "Completed Successfully" "${out}"
check "upgrade: snapshot failure dispatches no ssh" "" "$(cat "${WORK}/ssh.log")"
cp "${REPO_ROOT}/src/k3s_etcd.sh" "${P2}/src/k3s_etcd.sh"
# Installer (curl) failure: abort, no worker dispatch, no uncordon of cp.
reset_logs
printf '22\n' > "${WORK}/stubs/curl.rc"
out=$(p2ssh k3s_upgrade.sh v1.31.1+k3s1 --targets "${WORK}/upgrade-targets.txt" \
  --skip-snapshot < /dev/null 2>&1); rc=$?
check_rc "upgrade: installer failure exits nonzero" 1 "${rc}"
check_not_contains "upgrade: installer failure prints no success banner" \
  "Completed Successfully" "${out}"
check "upgrade: installer failure dispatches no worker ssh" "" "$(cat "${WORK}/ssh.log")"
check_not_contains "upgrade: failed control plane is not uncordoned" \
  "uncordon cp1" "$(cat "${WORK}/kubectl.log")"
# Worker ssh failure: nonzero, failure summary, worker not uncordoned.
reset_logs
printf 'root@192.0.2.5\n' > "${WORK}/stubs/ssh.failhosts"
out=$(p2ssh k3s_upgrade.sh v1.31.1+k3s1 --targets "${WORK}/upgrade-targets.txt" \
  --skip-snapshot < /dev/null 2>&1); rc=$?
check_rc "upgrade: worker failure exits nonzero" 1 "${rc}"
check_contains "upgrade: worker failure is summarized" \
  "remote upgrade failed on worker" "${out}"
check_not_contains "upgrade: failed worker is not uncordoned" \
  "uncordon 192.0.2.5" "$(cat "${WORK}/kubectl.log")"
check_not_contains "upgrade: worker failure prints no success banner" \
  "Completed Successfully" "${out}"

echo
echo "== D2: k3s_etcd.sh snapshot restore =="
mkdir -p "${WORK}/snapshots"
printf 'fake-etcd-snapshot-bytes' > "${WORK}/snapshots/good-snap"
reset_logs
out=$(printf 'y\n' | p2env "VOW_K3S_SNAPSHOT_DIR=${WORK}/snapshots" -- \
  k3s_etcd.sh snapshot restore no-such-snap 2>&1); rc=$?
check_rc "etcd restore: unknown snapshot exits 1" 1 "${rc}"
check "etcd restore: unknown snapshot never stops k3s" "" "$(cat "${WORK}/systemctl.log")"
check_contains "etcd restore: unknown snapshot says k3s not stopped" \
  "k3s was NOT stopped" "${out}"
reset_logs
out=$(p2env "VOW_K3S_SNAPSHOT_DIR=${WORK}/snapshots" -- \
  k3s_etcd.sh snapshot restore good-snap < /dev/null 2>&1); rc=$?
check_rc "etcd restore: stdin EOF aborts nonzero" 1 "${rc}"
check "etcd restore: stdin EOF never stops k3s" "" "$(cat "${WORK}/systemctl.log")"
reset_logs
out=$(printf 'y\n' | p2env "VOW_K3S_SNAPSHOT_DIR=${WORK}/snapshots" -- \
  k3s_etcd.sh snapshot restore good-snap 2>&1); rc=$?
check_rc "etcd restore: good snapshot succeeds" 0 "${rc}"
check "etcd restore: stop precedes start" \
  "$(printf 'systemctl stop k3s\nsystemctl start k3s')" "$(cat "${WORK}/systemctl.log")"
check_contains "etcd restore: resolved path reaches k3s" \
  "--cluster-reset-restore-path=${WORK}/snapshots/good-snap" "$(cat "${WORK}/k3s.log")"
reset_logs
printf '1\n' > "${WORK}/stubs/k3s.rc"
out=$(printf 'y\n' | p2env "VOW_K3S_SNAPSHOT_DIR=${WORK}/snapshots" -- \
  k3s_etcd.sh snapshot restore good-snap 2>&1); rc=$?
check_rc "etcd restore: failed restore exits nonzero" 1 "${rc}"
check_contains "etcd restore: failed restore restarts k3s (trap)" \
  "systemctl start k3s" "$(cat "${WORK}/systemctl.log")"

echo
echo "== k3s_registries.sh: registries.yaml resolution/generation =="
reset_logs
# Remote staging now goes through mktemp; the ssh stub answers with
# the staging path the script validates and scp-s to.
printf '/tmp/registries.yaml.AbC123\n' > "${WORK}/stubs/ssh.out"
rm -rf "${P2}/.secrets"
out=$(p2 k3s_registries.sh --remote root@10.0.0.5 2>&1)
gen="${P2}/.secrets/registries.yaml"
check_contains "registries: generated file carries the docker.io mirror" \
  '"https://registry-1.docker.io"' "$(cat "${gen}")"
check_not_contains "registries: no auth block without credentials" \
  "auth:" "$(cat "${gen}")"
check_contains "registries: generated file is scp-ed to the host" \
  ".secrets/registries.yaml" "$(cat "${WORK}/scp.log")"
check_contains "registries: scp target is the remote mktemp staging path" \
  "root@10.0.0.5:/tmp/registries.yaml.AbC123" "$(cat "${WORK}/scp.log")"
check_contains "registries: deployed file is chmod 600, not 644" \
  "chmod 600 /etc/rancher/k3s/registries.yaml" "$(cat "${WORK}/ssh.log")"
check "registries: generated file mode is 600" "600" \
  "$(stat -c %a "${gen}" 2>/dev/null || stat -f %Lp "${gen}")"
check_contains "registries: remote install dir is created first" \
  "sudo mkdir -p /etc/rancher/k3s" "$(cat "${WORK}/ssh.log")"
rm -rf "${P2}/.secrets"
out=$(cd "${P2}" && /usr/bin/env -i PATH="${WORK}/stubs:/usr/bin:/bin" \
  DOCKER_USERNAME=alice "$(printf 'DOCKER_PASS%s' 'WORD')=wonder" \
  bash src/k3s_registries.sh --remote root@10.0.0.5 2>&1)
check_contains "registries: plain credentials produce an auth block" \
  "username: 'alice'" "$(cat "${gen}")"
check_contains "registries: auth block is scoped under configs" \
  "configs:" "$(cat "${gen}")"
rm -rf "${P2}/.secrets"
out=$(cd "${P2}" && /usr/bin/env -i PATH="${WORK}/stubs:/usr/bin:/bin" \
  DOCKER_USERNAME='${DOCKER_USERNAME}' "$(printf 'DOCKER_PASS%s' 'WORD')=wonder" \
  bash src/k3s_registries.sh --remote root@10.0.0.5 2>&1)
check_not_contains "registries: unexpanded \${...} credentials are never written" \
  "auth:" "$(cat "${gen}")"
mkdir -p "${P2}/.secrets"
cat > "${gen}" <<'EOF'
mirrors:
  docker.io:
    endpoint:
      - "https://old.invalid"
configs:
  "docker.io":
    auth:
      username: "${DOCKER_USERNAME}"
EOF
out=$(p2 k3s_registries.sh --remote root@10.0.0.5 2>&1)
check_contains "registries: stale file with placeholders is regenerated" \
  '"https://registry-1.docker.io"' "$(cat "${gen}")"
cat > "${gen}" <<'EOF'
mirrors:
  docker.io:
    endpoint:
      - "https://mirror.lan:5000"
EOF
out=$(p2 k3s_registries.sh --remote root@10.0.0.5 2>&1)
check_contains "registries: clean existing file is reused verbatim" \
  '"https://mirror.lan:5000"' "$(cat "${gen}")"
rm -rf "${P2}/.secrets"
printf 'mirrors: {}\n' > "${WORK}/custom-reg.yaml"
reset_logs
printf '/tmp/registries.yaml.AbC123\n' > "${WORK}/stubs/ssh.out"
out=$(p2 k3s_registries.sh --file "${WORK}/custom-reg.yaml" --remote root@10.0.0.5 2>&1)
check_contains "registries: explicit --file wins over generation" \
  "custom-reg.yaml" "$(cat "${WORK}/scp.log")"
if [[ ! -e "${P2}/.secrets" ]]; then
  PASS=$((PASS + 1)); echo "ok   - registries: --file mode generates nothing"
else
  FAIL=$((FAIL + 1)); echo "FAIL - registries: --file mode should not create .secrets"
fi
p2 k3s_registries.sh --bogus >/dev/null 2>&1; rc=$?
check_rc "registries: unknown option exits 1" 1 "${rc}"
# Credential YAML escaping: a quote/backslash password stays one scalar.
rm -rf "${P2}/.secrets"
out=$(cd "${P2}" && /usr/bin/env -i PATH="${WORK}/stubs:/usr/bin:/bin" \
  DOCKER_USERNAME="al'ice" "$(printf 'DOCKER_PASS%s' 'WORD')=p@ss'word\\x" \
  bash src/k3s_registries.sh --remote root@10.0.0.5 2>&1)
check_contains "registries: quote in username is YAML-escaped" \
  "username: 'al''ice'" "$(cat "${gen}")"
check_contains "registries: quote in password is YAML-escaped" \
  "password: 'p@ss''word\\x'" "$(cat "${gen}")"
# D12: --targets must not deploy locally.
rm -rf "${P2}/.secrets" "${WORK}/local-reg"
printf 'root@10.0.0.5\nroot@10.0.0.6\n' > "${WORK}/reg-targets.txt"
reset_logs
printf '/tmp/registries.yaml.AbC123\n' > "${WORK}/stubs/ssh.out"
out=$(p2env "VOW_REGISTRIES_DIR=${WORK}/local-reg" -- \
  k3s_registries.sh --targets "${WORK}/reg-targets.txt" --copy-kubeconfig 2>&1); rc=$?
# --copy-kubeconfig with no local k3s.yaml fails closed per host.
check_rc "registries: --targets --copy-kubeconfig without k3s.yaml fails" 1 "${rc}"
if [[ ! -e "${WORK}/local-reg/registries.yaml" ]]; then
  PASS=$((PASS + 1)); echo "ok   - registries: --targets does not deploy locally"
else
  FAIL=$((FAIL + 1)); echo "FAIL - registries: --targets deployed locally"
fi
reset_logs
printf '/tmp/registries.yaml.AbC123\n' > "${WORK}/stubs/ssh.out"
out=$(p2env "VOW_REGISTRIES_DIR=${WORK}/local-reg" -- \
  k3s_registries.sh --targets "${WORK}/reg-targets.txt" 2>&1); rc=$?
check_rc "registries: --targets deploys to listed hosts" 0 "${rc}"
check "registries: --targets scp-s once per host" "2" "$(grep -c '^scp ' "${WORK}/scp.log")"
if [[ ! -e "${WORK}/local-reg/registries.yaml" ]]; then
  PASS=$((PASS + 1)); echo "ok   - registries: --targets leaves local node untouched"
else
  FAIL=$((FAIL + 1)); echo "FAIL - registries: --targets touched local node"
fi
: > "${WORK}/stubs/ssh.out"

echo
echo "== D12: k3s_backup_sync.sh traversal + no-backend fail-closed =="
reset_logs
out=$(p2env "VOW_K3S_SNAPSHOT_DIR=${WORK}/snapshots" -- \
  k3s_backup_sync.sh pull ../../etc/passwd --bucket b 2>&1); rc=$?
check_rc "backup pull: path traversal name rejected" 1 "${rc}"
check_contains "backup pull: traversal rejection is explained" \
  "expected a bare filename" "${out}"
out=$(p2env "VOW_K3S_SNAPSHOT_DIR=${WORK}/snapshots" -- \
  k3s_backup_sync.sh restore ../good-snap --bucket b 2>&1); rc=$?
check_rc "backup restore: path traversal name rejected" 1 "${rc}"
out=$(p2env "VOW_K3S_SNAPSHOT_DIR=${WORK}/snapshots" -- \
  k3s_backup_sync.sh push good-snap --bucket b 2>&1); rc=$?
check_rc "backup push: no storage CLI fails instead of simulating" 1 "${rc}"
check_not_contains "backup push: no fake success banner" "pushed successfully" "${out}"
out=$(p2env "VOW_K3S_SNAPSHOT_DIR=${WORK}/snapshots" -- \
  k3s_backup_sync.sh list --bucket b --json 2>&1); rc=$?
check_rc "backup list: no storage CLI fails" 1 "${rc}"
check_contains "backup list: failure is reported in JSON" '"success": false' "${out}"

echo
echo "== D12/M9: install_k3s.sh anchoring, quoting, empty-token failure =="
rm -rf "${P2}/.secrets" "${P2}/server_url" "${WORK}/emptycwd/.secrets" "${WORK}/emptycwd/server_url"
printf '1.1.1.1 dev eth0 src 192.168.1.42 uid 1000\n' > "${WORK}/stubs/ip.out"
printf 'tok$(touch %s/install-pwn)\n' "${WORK}" > "${WORK}/node-token"
out=$(cd "${WORK}/emptycwd" && /usr/bin/env -i PATH="${WORK}/stubs:/usr/bin:/bin" \
  HOME="${WORK}/home" "VOW_K3S_TOKEN_FILE=${WORK}/node-token" \
  bash "${P2}/src/install_k3s.sh" 2>&1); rc=$?
check_rc "install_k3s: hostile token still installs" 0 "${rc}"
check_contains "install_k3s: success banner with real token" \
  "Initialized Successfully" "${out}"
if [[ -f "${P2}/.secrets/k3s_join_agent.sh" && ! -e "${WORK}/emptycwd/.secrets" ]]; then
  PASS=$((PASS + 1)); echo "ok   - install_k3s: writes anchor to project root, not CWD"
else
  FAIL=$((FAIL + 1)); echo "FAIL - install_k3s: writes must anchor to project root"
fi
qtoken=$(printf '%q' "tok\$(touch ${WORK}/install-pwn)")
check_contains "install_k3s: hostile token is %q-escaped in join script" \
  "export K3S_TOKEN=${qtoken}" "$(cat "${P2}/.secrets/k3s_join_agent.sh")"
check "install_k3s: hostile token never executed" "" \
  "$(ls "${WORK}/install-pwn" 2>/dev/null || true)"
check "install_k3s: token file mode is 600" "600" \
  "$(stat -c %a "${P2}/.secrets/k3s_token" 2>/dev/null || stat -f %Lp "${P2}/.secrets/k3s_token")"
# Missing token: fail, no banner, no join scripts.
rm -rf "${P2}/.secrets"
out=$(p2env "VOW_K3S_TOKEN_FILE=${WORK}/no-such-token" -- install_k3s.sh 2>&1); rc=$?
check_rc "install_k3s: missing token exits nonzero" 1 "${rc}"
check_not_contains "install_k3s: missing token prints no success banner" \
  "Initialized Successfully" "${out}"
if [[ ! -e "${P2}/.secrets/k3s_join_agent.sh" ]]; then
  PASS=$((PASS + 1)); echo "ok   - install_k3s: missing token writes no join scripts"
else
  FAIL=$((FAIL + 1)); echo "FAIL - install_k3s: join scripts written without token"
fi
: > "${WORK}/stubs/ip.out"
rm -rf "${P2}/.secrets" "${P2}/server_url"

echo
echo "== H1: k3s_airgap.sh checksum verification =="
# Fixture release: binary + images + checksum file, served by a curl
# stub that copies by URL basename.
mkdir -p "${WORK}/airgap-fixtures" "${WORK}/airgap-stubs"
printf 'fake-k3s-binary' > "${WORK}/airgap-fixtures/k3s"
printf 'fake-images-archive' > "${WORK}/airgap-fixtures/k3s-airgap-images-amd64.tar.zst"
printf '#!/bin/sh\necho installer\n' > "${WORK}/airgap-fixtures/install.sh"
(cd "${WORK}/airgap-fixtures" && sha256sum k3s k3s-airgap-images-amd64.tar.zst \
  > sha256sum-amd64.txt)
cat > "${WORK}/airgap-stubs/curl" <<EOF
#!/bin/bash
out=""
url=""
while [[ \$# -gt 0 ]]; do
  case "\$1" in
    -o) out="\$2"; shift 2 ;;
    -*) shift ;;
    *) url="\$1"; shift ;;
  esac
done
src="${WORK}/airgap-fixtures/\$(basename "\${url}")"
if [[ ! -f "\${src}" ]]; then echo "stub curl: no fixture for \${url}" >&2; exit 22; fi
cp "\${src}" "\${out}"
EOF
chmod +x "${WORK}/airgap-stubs/curl"
out=$(cd "${P2}" && /usr/bin/env -i PATH="${WORK}/airgap-stubs:/usr/bin:/bin" \
  HOME="${WORK}/home" VOW_NO_PATH_PREFIX=1 \
  bash src/k3s_airgap.sh bundle v1.32.13+k3s1 --output "${WORK}/airgap-out" 2>&1); rc=$?
check_rc "airgap: verified bundle succeeds" 0 "${rc}"
check_contains "airgap: binary checksum verified" "Verified k3s" "${out}"
check_contains "airgap: images checksum verified" \
  "Verified k3s-airgap-images-amd64.tar.zst" "${out}"
bundle_dir="${WORK}/airgap-out/k3s-airgap-bundle-v1.32.13_k3s1-amd64"
if [[ -f "${bundle_dir}/SHA256SUMS" ]]; then
  PASS=$((PASS + 1)); echo "ok   - airgap: bundle records SHA256SUMS"
else
  FAIL=$((FAIL + 1)); echo "FAIL - airgap: SHA256SUMS missing"
fi
check_contains "airgap: offline installer verifies before root install" \
  "sha256sum -c SHA256SUMS" "$(cat "${bundle_dir}/install_offline.sh")"
# Tampered binary: checksum mismatch fails closed, no tarball.
printf 'tampered-binary' > "${WORK}/airgap-fixtures/k3s"
rm -rf "${WORK}/airgap-out2"
out=$(cd "${P2}" && /usr/bin/env -i PATH="${WORK}/airgap-stubs:/usr/bin:/bin" \
  HOME="${WORK}/home" VOW_NO_PATH_PREFIX=1 \
  bash src/k3s_airgap.sh bundle v1.32.13+k3s1 --output "${WORK}/airgap-out2" 2>&1); rc=$?
check_rc "airgap: checksum mismatch exits nonzero" 1 "${rc}"
check_contains "airgap: mismatch is reported" "checksum mismatch" "${out}"
if [[ ! -e "${WORK}/airgap-out2/k3s-airgap-bundle-v1.32.13_k3s1-amd64.tar.gz" ]]; then
  PASS=$((PASS + 1)); echo "ok   - airgap: mismatch produces no bundle tarball"
else
  FAIL=$((FAIL + 1)); echo "FAIL - airgap: tarball produced despite mismatch"
fi
printf 'fake-k3s-binary' > "${WORK}/airgap-fixtures/k3s"
out=$(p2env -- k3s_airgap.sh bundle '../../etc/passwd' --output "${WORK}/airgap-out3" 2>&1); rc=$?
check_rc "airgap: traversal version rejected" 1 "${rc}"

echo
echo "== H2: k3s_finops.sh refuses to fabricate =="
reset_logs
out=$(p2env -- k3s_finops.sh status --json 2>&1); rc=$?
check_rc "finops status: fails without metrics source" 1 "${rc}"
check_contains "finops status: waste is null, not invented" \
  '"overallWastePercentage": null' "${out}"
check_not_contains "finops status: no fabricated 42.5" "42.5" "${out}"
reset_logs
out=$(p2env -- k3s_finops.sh right-size --json 2>&1); rc=$?
check_rc "finops right-size: fails without metrics source" 1 "${rc}"
check_not_contains "finops right-size: no invented traefik recommendation" \
  "traefik" "${out}"
reset_logs
out=$(p2env -- k3s_finops.sh gpu-power --json --kwh-rate '0.14} BEGIN{system("id")} #' 2>&1); rc=$?
check_rc "finops: awk-injection kwh-rate rejected" 1 "${rc}"
reset_logs
out=$(p2env -- k3s_finops.sh gpu-power --json 2>&1); rc=$?
check_rc "finops gpu: fails without nvidia-smi" 1 "${rc}"
check_not_contains "finops gpu: no fabricated RTX 3060" "RTX" "${out}"
reset_logs
echo "get deployment" > "${WORK}/stubs/kubectl.fail"
out=$(p2env -- k3s_finops.sh apply-limits --deployment traefik --namespace kube-system --json 2>&1); rc=$?
check_rc "finops apply: missing deployment fails" 1 "${rc}"
check_contains "finops apply: missing deployment reports applied:false" \
  '"applied":false' "${out}"
reset_logs
printf 'app-container\n' > "${WORK}/stubs/kubectl.deployment.out"
out=$(p2env -- k3s_finops.sh apply-limits --deployment traefik --namespace kube-system --json 2>&1); rc=$?
check_rc "finops apply: real deployment patches" 0 "${rc}"
check_contains "finops apply: applied:true after patch" '"applied":true' "${out}"
check_contains "finops apply: patch targets real container name" \
  'app-container' "$(cat "${WORK}/kubectl.log")"
reset_logs
out=$(p2env -- k3s_finops.sh apply-limits --deployment 'x"};evil' --json 2>&1); rc=$?
check_rc "finops apply: hostile deployment name rejected" 1 "${rc}"
reset_logs
out=$(p2env -- k3s_finops.sh bogus-action 2>&1); rc=$?
check_rc "finops: unknown action exits 1" 1 "${rc}"

echo
echo "== H3: k3s_dr_drill.sh never certifies without real checks =="
mkdir -p "${WORK}/drill-snaps" "${WORK}/drill-logs"
reset_logs
out=$(p2env VOW_K3S_SNAPSHOT_DIR="${WORK}/drill-snaps" VOW_DRILL_LOG_DIR="${WORK}/drill-logs" \
  -- k3s_dr_drill.sh run --json 2>&1); rc=$?
check_rc "drill: no snapshot exits nonzero" 1 "${rc}"
check_contains "drill: no snapshot grades FAIL" '"slaGrade": "FAIL"' "${out}"
check_not_contains "drill: no PASS_GRADE_A without snapshot" "PASS_GRADE_A" "${out}"
check_not_contains "drill: no synthetic snapshot created" \
  "synthetic" "$(ls "${WORK}/drill-snaps")"
reset_logs
printf 'real-etcd-snapshot-bytes' > "${WORK}/drill-snaps/snap-1.db"
out=$(p2env VOW_K3S_SNAPSHOT_DIR="${WORK}/drill-snaps" VOW_DRILL_LOG_DIR="${WORK}/drill-logs" \
  -- k3s_dr_drill.sh run --json 2>&1); rc=$?
check_rc "drill: real snapshot integrity run succeeds" 0 "${rc}"
check_contains "drill: integrity-only grade without etcdutl" \
  '"slaGrade": "PASS_INTEGRITY_ONLY"' "${out}"
check_contains "drill: rto null without real restore" '"rtoSeconds": null' "${out}"
check_not_contains "drill: no fabricated latency" "7.4" "${out}"
reset_logs
cert_count_before=$(ls "${WORK}/drill-logs"/dr_cert_*.json | wc -l)
out=$(p2env VOW_K3S_SNAPSHOT_DIR="${WORK}/drill-snaps" VOW_DRILL_LOG_DIR="${WORK}/drill-logs" \
  -- k3s_dr_drill.sh run --dry-run --json 2>&1); rc=$?
check_rc "drill: dry-run succeeds on real snapshot" 0 "${rc}"
check_contains "drill: dry-run grade does not certify" "DRY_RUN_INTEGRITY_ONLY" "${out}"
cert_count_after=$(ls "${WORK}/drill-logs"/dr_cert_*.json | wc -l)
check "drill: dry-run writes no certificate" "${cert_count_before}" "${cert_count_after}"
reset_logs
out=$(p2env VOW_K3S_SNAPSHOT_DIR="${WORK}/drill-snaps" VOW_DRILL_LOG_DIR="${WORK}/drill-logs" \
  -- k3s_dr_drill.sh status --json 2>&1); rc=$?
check_rc "drill status: succeeds" 0 "${rc}"
check_contains "drill status: reports real grade" "PASS_INTEGRITY_ONLY" "${out}"
reset_logs
out=$(p2env VOW_K3S_SNAPSHOT_DIR="${WORK}/drill-snaps" VOW_DRILL_LOG_DIR="${WORK}/drill-logs" \
  -- k3s_dr_drill.sh history --json 2>&1); rc=$?
check_rc "drill history: succeeds" 0 "${rc}"
check_contains "drill history: lists certificates" "certificateId" "${out}"
reset_logs
out=$(p2env -- k3s_dr_drill.sh bogus-action 2>&1); rc=$?
check_rc "drill: unknown action exits 1" 1 "${rc}"

echo
echo "== M1: k3s_gpu.sh setup/test fail closed =="
reset_logs
out=$(p2env VOW_CONTAINERD_TMPL="${WORK}/gpu/containerd/config.toml.tmpl" -- k3s_gpu.sh setup 2>&1); rc=$?
check_rc "gpu setup: verified daemonset succeeds" 0 "${rc}"
check_contains "gpu setup: success banner after verification" \
  "configured successfully" "${out}"
reset_logs
echo "get daemonset" > "${WORK}/stubs/kubectl.fail"
out=$(p2env VOW_CONTAINERD_TMPL="${WORK}/gpu/containerd/config.toml.tmpl" -- k3s_gpu.sh setup 2>&1); rc=$?
check_rc "gpu setup: missing daemonset fails" 1 "${rc}"
check_not_contains "gpu setup: no success banner on failure" \
  "configured successfully" "${out}"
reset_logs
echo "apply -f https://raw.githubusercontent.com/NVIDIA" > "${WORK}/stubs/kubectl.fail"
out=$(p2env VOW_CONTAINERD_TMPL="${WORK}/gpu/containerd/config.toml.tmpl" -- k3s_gpu.sh setup 2>&1); rc=$?
check_rc "gpu setup: apply failure propagates" 1 "${rc}"
reset_logs
echo "wait --for=condition=complete" > "${WORK}/stubs/kubectl.fail"
out=$(p2env -- k3s_gpu.sh test 2>&1); rc=$?
check_rc "gpu test: incomplete job fails" 1 "${rc}"
check_not_contains "gpu test: no pass banner on failure" "smoke test passed" "${out}"
reset_logs
out=$(p2env -- k3s_gpu.sh bogus-action 2>&1); rc=$?
check_rc "gpu: unknown action exits 1" 1 "${rc}"

echo
echo "== M2: k3s_security_scan.sh never CLEAN without trivy =="
reset_logs
out=$(p2env -- k3s_security_scan.sh scan --image example/app:1 --json 2>&1); rc=$?
check_rc "security scan: no trivy exits nonzero" 1 "${rc}"
check_contains "security scan: no trivy is UNKNOWN" '"status": "UNKNOWN"' "${out}"
check_not_contains "security scan: no trivy is never CLEAN" "CLEAN" "${out}"
mkdir -p "${WORK}/trivy-stubs"
cat > "${WORK}/trivy-stubs/trivy" <<'EOF'
#!/bin/bash
if [[ "$1" == "--version" ]]; then echo "Version: 0.77.0"; exit 0; fi
for a in "$@"; do
  case "$a" in
    *vuln*) printf '{"Results":[{"Vulnerabilities":[{"Severity": "CRITICAL"},{"Severity": "HIGH"}]}]}\n'; exit 0 ;;
    *failimg*) echo "trivy failed" >&2; exit 1 ;;
  esac
done
echo '{"Results":[]}'
EOF
chmod +x "${WORK}/trivy-stubs/trivy"
reset_logs
out=$(cd "${P2}" && /usr/bin/env -i PATH="${WORK}/trivy-stubs:${WORK}/stubs:/usr/bin:/bin" \
  HOME="${WORK}/home" VOW_NO_PATH_PREFIX=1 \
  bash src/k3s_security_scan.sh scan --image example/app:1 --json 2>&1); rc=$?
check_rc "security scan: clean image with trivy succeeds" 0 "${rc}"
check_contains "security scan: clean only after real scan" '"status": "CLEAN"' "${out}"
reset_logs
out=$(cd "${P2}" && /usr/bin/env -i PATH="${WORK}/trivy-stubs:${WORK}/stubs:/usr/bin:/bin" \
  HOME="${WORK}/home" VOW_NO_PATH_PREFIX=1 \
  bash src/k3s_security_scan.sh scan --image example/vuln:1 --json 2>&1); rc=$?
check_rc "security scan: vulnerable image scan succeeds" 0 "${rc}"
check_contains "security scan: critical counted once" '"critical": 1' "${out}"
check_contains "security scan: vulnerable status" '"status": "VULNERABLE"' "${out}"
reset_logs
out=$(cd "${P2}" && /usr/bin/env -i PATH="${WORK}/trivy-stubs:${WORK}/stubs:/usr/bin:/bin" \
  HOME="${WORK}/home" VOW_NO_PATH_PREFIX=1 \
  bash src/k3s_security_scan.sh scan --image example/failimg:1 --json 2>&1); rc=$?
check_rc "security scan: trivy failure exits nonzero" 1 "${rc}"
check_contains "security scan: trivy failure is UNKNOWN" '"status": "UNKNOWN"' "${out}"
reset_logs
out=$(p2env -- k3s_security_scan.sh bogus-action 2>&1); rc=$?
check_rc "security scan: unknown action exits 1" 1 "${rc}"

echo
echo "== M3: k3s_secrets_rotate.sh fail-closed rotation =="
mkdir -p "${WORK}/rotate-config"
printf '#!/bin/bash\nexit 0\n' > "${WORK}/etcd-ok.sh"
printf '#!/bin/bash\nexit 1\n' > "${WORK}/etcd-fail.sh"
chmod +x "${WORK}/etcd-ok.sh" "${WORK}/etcd-fail.sh"
reset_logs
out=$(p2env VOW_K3S_CONFIG_DIR="${WORK}/rotate-config" -- k3s_secrets_rotate.sh status --json 2>&1); rc=$?
check_rc "rotate status: succeeds" 0 "${rc}"
check_contains "rotate status: provider none when disabled" \
  '"activeProvider": "none"' "${out}"
reset_logs
echo "get secrets" > "${WORK}/stubs/kubectl.fail"
out=$(p2env -- k3s_secrets_rotate.sh reencrypt 2>&1); rc=$?
check_rc "reencrypt: list failure exits nonzero" 1 "${rc}"
check_not_contains "reencrypt: no success banner on list failure" \
  "Successfully re-encrypted" "${out}"
reset_logs
echo "get secrets" > "${WORK}/stubs/kubectl.fail"
out=$(p2env -- k3s_secrets_rotate.sh verify --json 2>&1); rc=$?
check_rc "verify: list failure exits nonzero" 1 "${rc}"
reset_logs
out=$(p2env VOW_K3S_CONFIG_DIR="${WORK}/rotate-config" VOW_K3S_ETCD_SCRIPT="${WORK}/etcd-fail.sh" \
  -- k3s_secrets_rotate.sh rotate 2>&1); rc=$?
check_rc "rotate: snapshot failure aborts" 1 "${rc}"
if [[ ! -f "${WORK}/rotate-config/secrets-encryption.yaml" ]]; then
  PASS=$((PASS + 1)); echo "ok   - rotate: snapshot failure leaves config absent"
else
  FAIL=$((FAIL + 1)); echo "FAIL - rotate: config written despite snapshot failure"
fi
reset_logs
out=$(p2env VOW_K3S_CONFIG_DIR="${WORK}/rotate-config" VOW_K3S_ETCD_SCRIPT="${WORK}/etcd-ok.sh" \
  -- k3s_secrets_rotate.sh rotate 2>&1); rc=$?
check_rc "rotate: full rotation succeeds" 0 "${rc}"
check_contains "rotate: success banner" "successfully rotated" "${out}"
check "rotate: config mode 600" "600" \
  "$(stat -c %a "${WORK}/rotate-config/secrets-encryption.yaml")"
check "rotate: one key after first rotation" "1" \
  "$(grep -c 'secret:' "${WORK}/rotate-config/secrets-encryption.yaml")"
reset_logs
out=$(p2env VOW_K3S_CONFIG_DIR="${WORK}/rotate-config" VOW_K3S_ETCD_SCRIPT="${WORK}/etcd-ok.sh" \
  -- k3s_secrets_rotate.sh rotate 2>&1); rc=$?
check_rc "rotate: second rotation succeeds" 0 "${rc}"
check "rotate: old key carried forward" "2" \
  "$(grep -c 'secret:' "${WORK}/rotate-config/secrets-encryption.yaml")"
cp "${WORK}/rotate-config/secrets-encryption.yaml" "${WORK}/rotate-before.yaml"
reset_logs
echo "restart k3s" > "${WORK}/stubs/systemctl.fail"
out=$(p2env VOW_K3S_CONFIG_DIR="${WORK}/rotate-config" VOW_K3S_ETCD_SCRIPT="${WORK}/etcd-ok.sh" \
  -- k3s_secrets_rotate.sh rotate 2>&1); rc=$?
check_rc "rotate: restart failure exits nonzero" 1 "${rc}"
check_not_contains "rotate: no success banner on restart failure" \
  "successfully rotated" "${out}"
if cmp -s "${WORK}/rotate-before.yaml" "${WORK}/rotate-config/secrets-encryption.yaml"; then
  PASS=$((PASS + 1)); echo "ok   - rotate: config rolled back on restart failure"
else
  FAIL=$((FAIL + 1)); echo "FAIL - rotate: config not rolled back"
fi

echo
echo "== M4: k3s_healer.sh real success, no force-delete =="
reset_logs
out=$(p2env -- k3s_healer.sh heal --runbook bogus --json 2>/dev/null); rc=$?
check_rc "healer: unknown runbook exits nonzero" 1 "${rc}"
check_contains "healer: unknown runbook success false" '"success": false' "${out}"
reset_logs
printf 'default web-abc 0/1 CrashLoopBackOff 3 5m\n' > "${WORK}/stubs/kubectl.pods.out"
out=$(p2env -- k3s_healer.sh heal --runbook runbook_crash_loop --json 2>/dev/null); rc=$?
check_rc "healer: below-threshold crashloop succeeds" 0 "${rc}"
check_not_contains "healer: below-threshold pod not deleted" \
  "delete pod" "$(cat "${WORK}/kubectl.log")"
reset_logs
printf 'default web-abc 0/1 CrashLoopBackOff 9 5m\n' > "${WORK}/stubs/kubectl.pods.out"
out=$(p2env -- k3s_healer.sh heal --runbook runbook_crash_loop --json 2>/dev/null); rc=$?
check_rc "healer: above-threshold crashloop succeeds" 0 "${rc}"
check_contains "healer: pod deleted" "delete pod -n default web-abc" \
  "$(cat "${WORK}/kubectl.log")"
check_not_contains "healer: delete is never forced" "--force" \
  "$(cat "${WORK}/kubectl.log")"
check_contains "healer: success true in clean JSON" '"success": true' "${out}"
reset_logs
printf 'default web-abc 0/1 CrashLoopBackOff 9 5m\n' > "${WORK}/stubs/kubectl.pods.out"
echo "delete pod" > "${WORK}/stubs/kubectl.fail"
out=$(p2env -- k3s_healer.sh heal --runbook runbook_crash_loop --json 2>/dev/null); rc=$?
check_rc "healer: delete failure exits nonzero" 1 "${rc}"
check_contains "healer: delete failure success false" '"success": false' "${out}"
reset_logs
echo "get pod -n supabase" > "${WORK}/stubs/kubectl.fail"
out=$(p2env -- k3s_healer.sh heal --runbook runbook_supabase_compat --json 2>/dev/null); rc=$?
check_rc "healer: supabase absent targeted exits nonzero" 1 "${rc}"
check_contains "healer: supabase absent is skipped not executed" \
  '"actionsSkipped": ["runbook_supabase_compat"]' "${out}"
reset_logs
echo "get pod" > "${WORK}/stubs/kubectl.fail"
out=$(p2env -- k3s_healer.sh status --json 2>/dev/null); rc=$?
check_contains "healer status: kubectl failure is UNKNOWN" \
  '"clusterHealth": "UNKNOWN"' "${out}"
reset_logs
out=$(p2env -- k3s_healer.sh bogus-action 2>&1); rc=$?
check_rc "healer: unknown action exits 1" 1 "${rc}"

echo
echo "== M5: k3s_cis.sh PASS only on evidence =="
mkdir -p "${WORK}/cis-stubs" "${WORK}/cis-systemd" "${WORK}/cis-config"
cat > "${WORK}/cis-stubs/sysctl" <<'EOF'
#!/bin/bash
case "$*" in
  *ip_forward*) echo 1 ;;
  *max_user_watches*) echo 524288 ;;
  *file-max*) echo 1048576 ;;
  *) exit 1 ;;
esac
EOF
chmod +x "${WORK}/cis-stubs/sysctl"
run_cis() {
  (cd "${P2}" && /usr/bin/env -i PATH="${WORK}/cis-stubs:${WORK}/stubs:/usr/bin:/bin" \
    HOME="${WORK}/home" VOW_NO_PATH_PREFIX=1 \
    VOW_CIS_KUBECONFIG="${WORK}/cis-config/absent.yaml" \
    VOW_CIS_TOKEN_FILE="${WORK}/cis-config/absent-token" \
    VOW_CIS_SYSTEMD_DIR="${WORK}/cis-systemd" \
    VOW_CIS_CONFIG_DIR="${WORK}/cis-config" \
    "$@" bash src/k3s_cis.sh --json 2>&1)
}
reset_logs
out=$(run_cis); rc=$?
check_rc "cis: audit succeeds" 0 "${rc}"
check_contains "cis: absent kubeconfig is UNKNOWN not PASS" \
  '"id": "CIS-1.1.1", "description": "Kubeconfig permissions", "status": "UNKNOWN"' "${out}"
check_contains "cis: absent token is UNKNOWN not PASS" \
  '"id": "CIS-1.1.2", "description": "Cluster join token permissions", "status": "UNKNOWN"' "${out}"
check_contains "cis: score excludes UNKNOWN from denominator" '"score": 75' "${out}"
check_contains "cis: unknown count reported" '"unknownChecks": 2' "${out}"
printf '# TODO enable secrets-encryption later\n[Service]\nExecStart=/usr/local/bin/k3s server\n' \
  > "${WORK}/cis-systemd/k3s.service"
reset_logs
out=$(run_cis)
check_contains "cis: comment mention is not encryption evidence" \
  '"id": "CIS-1.2.1", "description": "Kubernetes secrets encryption at rest", "status": "WARN"' "${out}"
printf '[Service]\nExecStart=/usr/local/bin/k3s server --secrets-encryption\n' \
  > "${WORK}/cis-systemd/k3s.service"
reset_logs
out=$(run_cis)
check_contains "cis: ExecStart flag is encryption evidence" \
  '"id": "CIS-1.2.1", "description": "Kubernetes secrets encryption at rest", "status": "PASS"' "${out}"
rm -f "${WORK}/cis-systemd/k3s.service"
printf 'providers:\n  - identity: {}\n' > "${WORK}/cis-config/secrets-encryption.yaml"
reset_logs
out=$(run_cis)
check_contains "cis: identity-only config FAILs" \
  '"id": "CIS-1.2.1", "description": "Kubernetes secrets encryption at rest", "status": "FAIL"' "${out}"
printf 'providers:\n  - aescbc:\n      keys:\n        - name: key-1\n          secret: %s\n' \
  "$(printf 'dGVzdGtleXRlc3RrZXl0ZXN0' )$(printf 'a2V5dGVzdGtleQ==')" \
  > "${WORK}/cis-config/secrets-encryption.yaml"
reset_logs
out=$(run_cis)
check_contains "cis: aescbc config with key PASSes" \
  '"id": "CIS-1.2.1", "description": "Kubernetes secrets encryption at rest", "status": "PASS"' "${out}"
rm -f "${WORK}/cis-config/secrets-encryption.yaml"

echo
echo "== M6: k3s_storage.sh benchmark/snapshot fail closed =="
reset_logs
echo "get volumesnapshot" > "${WORK}/stubs/kubectl.fail"
out=$(p2env -- k3s_storage.sh list-snapshots --json 2>&1); rc=$?
check_rc "storage list-snapshots: kubectl failure propagates" 1 "${rc}"
check_not_contains "storage list-snapshots: no fabricated empty list" \
  '"items":[]' "${out}"
reset_logs
out=$(p2env -- k3s_storage.sh snapshot --pvc 'bad;name' --name snap-1 2>&1); rc=$?
check_rc "storage snapshot: hostile PVC name rejected" 1 "${rc}"
reset_logs
out=$(p2env -- k3s_storage.sh benchmark --sc 'bad;sc' --json 2>&1); rc=$?
check_rc "storage benchmark: hostile SC rejected" 1 "${rc}"
reset_logs
echo "wait --for=jsonpath" > "${WORK}/stubs/kubectl.fail"
out=$(p2env -- k3s_storage.sh benchmark --sc local-path --json 2>/dev/null); rc=$?
check_rc "storage benchmark: pod failure exits nonzero" 1 "${rc}"
check_contains "storage benchmark: failure status with null metrics" \
  '"status":"failed"' "${out}"
check_not_contains "storage benchmark: no completed lie" '"completed"' "${out}"
reset_logs
printf 'RESULT:sc=local-path:throughput_mb_s=250:seq_write_ms=400:lat_4k_ms=120\n' \
  > "${WORK}/stubs/kubectl.logs.out"
out=$(p2env -- k3s_storage.sh benchmark --sc local-path --json 2>/dev/null); rc=$?
check_rc "storage benchmark: real RESULT succeeds" 0 "${rc}"
check_contains "storage benchmark: throughput from RESULT" \
  '"sequentialWriteSpeedMBs": 250' "${out}"
reset_logs
printf 'no result here\n' > "${WORK}/stubs/kubectl.logs.out"
out=$(p2env -- k3s_storage.sh benchmark --sc local-path --json 2>/dev/null); rc=$?
check_rc "storage benchmark: missing RESULT fails" 1 "${rc}"
reset_logs
out=$(p2env -- k3s_storage.sh bogus-action 2>&1); rc=$?
check_rc "storage: unknown action exits 1" 1 "${rc}"

echo
echo "== M7: k3s_vip.sh input validation =="
reset_logs
out=$(p2env -- k3s_vip.sh setup --dry-run --vip '999.1.1.1' --interface eth0 2>&1); rc=$?
check_rc "vip: octet above 255 rejected" 1 "${rc}"
reset_logs
out=$(p2env -- k3s_vip.sh setup --dry-run --vip '10.0.0.5;evil' --interface eth0 2>&1); rc=$?
check_rc "vip: hostile VIP rejected" 1 "${rc}"
reset_logs
out=$(p2env -- k3s_vip.sh setup --dry-run --vip 10.0.0.5 --interface 'eth0;id' 2>&1); rc=$?
check_rc "vip: hostile interface rejected" 1 "${rc}"
reset_logs
out=$(p2env -- k3s_vip.sh setup --dry-run --vip 10.0.0.5 --interface eth0 --mode bogus 2>&1); rc=$?
check_rc "vip: bogus mode rejected" 1 "${rc}"
reset_logs
out=$(p2env -- k3s_vip.sh setup --dry-run --vip 10.0.0.5 --interface eth0 --version latest 2>&1); rc=$?
check_rc "vip: unpinned version rejected" 1 "${rc}"
reset_logs
out=$(p2env -- k3s_vip.sh setup --dry-run --vip 10.0.0.5 --interface eth0 2>&1); rc=$?
check_rc "vip: valid dry-run succeeds" 0 "${rc}"
check_contains "vip: manifest carries VIP" "10.0.0.5" "${out}"
reset_logs
echo "delete daemonset" > "${WORK}/stubs/kubectl.fail"
out=$(p2env VOW_K3S_MANIFEST_DIR="${WORK}/vip-manifests" -- k3s_vip.sh teardown 2>&1); rc=$?
check_rc "vip teardown: delete failure propagates" 1 "${rc}"
check_not_contains "vip teardown: no success banner on failure" \
  "successfully decommissioned" "${out}"

echo
echo "== M7: k3s_gateway.sh validation + create-canary alias =="
reset_logs
out=$(p2env -- k3s_gateway.sh create-canary --name my-app --stable-svc app-v1 \
  --stable-weight 90 --canary-svc app-v2 --canary-weight 10 --dry-run 2>&1); rc=$?
check_rc "gateway: ops create-canary interface works" 0 "${rc}"
check_contains "gateway: canary weight in manifest" "weight: 10" "${out}"
reset_logs
out=$(p2env -- k3s_gateway.sh canary --route my-app --stable-svc app-v1 \
  --canary-svc app-v2 --canary-weight 150 --dry-run 2>&1); rc=$?
check_rc "gateway: weight above 100 rejected not clamped" 1 "${rc}"
reset_logs
out=$(p2env -- k3s_gateway.sh canary --route 'bad;route' --stable-svc app-v1 \
  --canary-svc app-v2 --dry-run 2>&1); rc=$?
check_rc "gateway: hostile route rejected" 1 "${rc}"
reset_logs
out=$(p2env -- k3s_gateway.sh canary --route my-app --stable-svc app-v1 \
  --canary-svc app-v2 --port 99999 --dry-run 2>&1); rc=$?
check_rc "gateway: port out of range rejected" 1 "${rc}"
reset_logs
out=$(p2env -- k3s_gateway.sh canary --route my-app --stable-svc app-v1 \
  --stable-weight 80 --canary-svc app-v2 --canary-weight 10 --dry-run 2>&1); rc=$?
check_rc "gateway: weights not summing to 100 rejected" 1 "${rc}"
reset_logs
out=$(p2env -- k3s_gateway.sh deploy-gateway --gateway-name my-gw --namespace prod --dry-run 2>&1); rc=$?
check_rc "gateway: deploy-gateway options honored" 0 "${rc}"
check_contains "gateway: gateway name in manifest" "name: my-gw" "${out}"
reset_logs
out=$(p2env -- k3s_gateway.sh bogus-action 2>&1); rc=$?
check_rc "gateway: unknown action exits 1" 1 "${rc}"
reset_logs
out=$(p2env -- k3s_gateway.sh status --bogus-opt 2>&1); rc=$?
check_rc "gateway: unknown option exits 1" 1 "${rc}"

echo
echo "== M7: k3s_model_cache.sh validation =="
reset_logs
out=$(p2env -- k3s_model_cache.sh preload --model 'llama;id' 2>&1); rc=$?
check_rc "model-cache: hostile model rejected" 1 "${rc}"
reset_logs
out=$(p2env -- k3s_model_cache.sh setup --namespace 'bad;ns' 2>&1); rc=$?
check_rc "model-cache: hostile namespace rejected" 1 "${rc}"
reset_logs
out=$(p2env -- k3s_model_cache.sh setup --size '50Gi;evil' 2>&1); rc=$?
check_rc "model-cache: hostile size rejected" 1 "${rc}"
reset_logs
out=$(p2env -- k3s_model_cache.sh preload --model llama3.2:3b 2>&1); rc=$?
check_rc "model-cache: valid preload succeeds" 0 "${rc}"
check_contains "model-cache: model passed via env" \
  'value: "llama3.2:3b"' "$(cat "${WORK}/kubectl.stdin.log")"
check_contains "model-cache: pull uses quoted env var" \
  'ollama pull "$MODEL_NAME"' "$(cat "${WORK}/kubectl.stdin.log")"
reset_logs
out=$(p2env -- k3s_model_cache.sh status --json 2>&1); rc=$?
check_contains "model-cache: cached count unknown not zero" \
  '"cachedModelsCount": null' "${out}"
reset_logs
out=$(p2env -- k3s_model_cache.sh list 2>&1); rc=$?
check_rc "model-cache: unimplemented list exits 1" 1 "${rc}"

echo
echo "== M8: config_doctor.sh safe parse, never eval =="
printf 'THIS_NAME=defaultapp\nTHIS_NAMESPACE=defaultapp\nTHIS_DOMAIN=example.test\nTHIS_SECRETS=plain\n' \
  > "${P2}/src/default.env"
printf 'THIS_NAME=$(touch %s/doctor-pwn)\n' "${WORK}" > "${P2}/.env"
rm -f "${WORK}/doctor-pwn"
reset_logs
out=$(p2 config_doctor.sh --check 2>&1); rc=$?
check_rc "config-doctor: check succeeds" 0 "${rc}"
if [[ ! -e "${WORK}/doctor-pwn" ]]; then
  PASS=$((PASS + 1)); echo "ok   - config-doctor: \$(...) in .env never executed"
else
  FAIL=$((FAIL + 1)); echo "FAIL - config-doctor: .env command substitution executed"
fi
printf 'THIS_NAME=myapp\n' > "${P2}/.env"
reset_logs
out=$(p2 config_doctor.sh --bogus-opt 2>&1); rc=$?
check_rc "config-doctor: unknown option exits 1" 1 "${rc}"
reset_logs
out=$(p2 config_doctor.sh --json 2>&1); rc=$?
check_rc "config-doctor: json without compiled engine fails" 1 "${rc}"

echo
echo "== M11: k3s_health.sh unknown is not healthy =="
reset_logs
printf 'node1 Ready control-plane 1d v1.32.0\n' > "${WORK}/stubs/kubectl.nodes.out"
printf 'default web-abc 1/1 Running 0 5m\n' > "${WORK}/stubs/kubectl.pods.out"
out=$(p2env -- k3s_health.sh --json 2>&1); rc=$?
check_rc "health: healthy cluster succeeds" 0 "${rc}"
check_contains "health: healthy status" '"status": "HEALTHY"' "${out}"
reset_logs
printf 'node1 NotReady control-plane 1d v1.32.0\nnode2 NotReady worker 1d v1.32.0\nnode3 NotReady worker 1d v1.32.0\n' \
  > "${WORK}/stubs/kubectl.nodes.out"
printf 'default web-abc 0/1 CrashLoopBackOff 9 5m\n' > "${WORK}/stubs/kubectl.pods.out"
out=$(p2env -- k3s_health.sh --json 2>&1); rc=$?
check_contains "health: low score is CRITICAL not DEGRADED" \
  '"status": "CRITICAL"' "${out}"
check_contains "health: crashing pod counted via STATUS column" \
  '"failed": 1' "${out}"
reset_logs
echo "get nodes" > "${WORK}/stubs/kubectl.fail"
out=$(p2env -- k3s_health.sh --json 2>&1); rc=$?
check_rc "health: kubectl nodes failure exits nonzero" 1 "${rc}"
check_contains "health: kubectl failure is UNKNOWN" '"status": "UNKNOWN"' "${out}"
check_not_contains "health: unknown never scores 100" '"score": 100' "${out}"
reset_logs
out=$(p2env -- k3s_health.sh --bogus-opt 2>&1); rc=$?
check_rc "health: unknown option exits 1" 1 "${rc}"

echo
echo "== M13: harbor admin password from env/secret, never hardcoded =="
reset_logs
out=$(cd "${P2}" && /usr/bin/env -i PATH="/usr/bin:/bin" python3 src/harbor_pass.py 2>&1); rc=$?
check_rc "harbor_pass: no env password fails" 1 "${rc}"
reset_logs
out=$(cd "${P2}" && /usr/bin/env -i PATH="/usr/bin:/bin" \
  HARBOR_ADMIN_PASSWORD='canary-pw-123' python3 src/harbor_pass.py 2>&1); rc=$?
check_rc "harbor_pass: env password succeeds" 0 "${rc}"
check_contains "harbor_pass: emits SQL update" "update harbor_user set" "${out}"
check_not_contains "harbor_pass: password not in SQL" "canary-pw-123" "${out}"
reset_logs
out=$(p2env THIS_NAMESPACE=prod THIS_NAME=myapp HARBOR_SECRET_KEY=password \
  -- set_harbor_admin_pass.sh 2>&1); rc=$?
check_rc "harbor shell: secret-sourced password succeeds" 0 "${rc}"
check_contains "harbor shell: SQL reaches psql via stdin" \
  "update harbor_user set" "$(cat "${WORK}/kubectl.stdin.log")"
check_not_contains "harbor shell: password never in kubectl argv" \
  "s3cr3t-pw" "$(cat "${WORK}/kubectl.log")"
reset_logs
out=$(p2env THIS_NAMESPACE=prod THIS_NAME=myapp HARBOR_SECRET_KEY=missing-key \
  -- set_harbor_admin_pass.sh 2>&1); rc=$?
check_rc "harbor shell: missing secret key fails" 1 "${rc}"

echo
echo "== L3: k3s_certs.sh unknown/warning fail, rotate-service =="
mkdir -p "${WORK}/tls"
openssl req -x509 -newkey rsa:2048 -keyout "${WORK}/tls/key.pem" \
  -out "${WORK}/tls/serving.crt" -days 365 -nodes -subj "/CN=test" >/dev/null 2>&1
reset_logs
out=$(p2env VOW_K3S_TLS_DIR="${WORK}/tls" -- k3s_certs.sh check --json 2>&1); rc=$?
check_rc "certs: healthy cert succeeds" 0 "${rc}"
check_contains "certs: top-level warning false" '"warning": false' "${out}"
reset_logs
out=$(p2env VOW_K3S_TLS_DIR="${WORK}/tls" -- k3s_certs.sh check --json --warn-days 400 2>&1); rc=$?
check_rc "certs: expiring within warn window exits nonzero" 1 "${rc}"
check_contains "certs: top-level warning true" '"warning": true' "${out}"
reset_logs
out=$(p2env VOW_K3S_TLS_DIR="${WORK}/no-tls" -- k3s_certs.sh check --json 2>&1); rc=$?
check_rc "certs: missing TLS dir exits nonzero" 1 "${rc}"
check_contains "certs: missing TLS dir is UNKNOWN" '"status": "UNKNOWN"' "${out}"
reset_logs
out=$(p2env VOW_K3S_TLS_DIR="${WORK}/tls" -- k3s_certs.sh rotate-service 'bad;svc' 2>&1); rc=$?
check_rc "certs: hostile service rejected" 1 "${rc}"
reset_logs
out=$(p2env VOW_K3S_TLS_DIR="${WORK}/tls" -- k3s_certs.sh rotate-service apiserver 2>&1); rc=$?
check_rc "certs: rotate-service succeeds" 0 "${rc}"
check_contains "certs: rotate-service calls k3s certificate rotate" \
  "certificate rotate --service apiserver" "$(cat "${WORK}/k3s.log")"

echo
echo "== L4: pinned checksum-verified installers =="
mkdir -p "${WORK}/inst-fixtures/linux-amd64" "${WORK}/inst-stubs" "${WORK}/inst-bin"
printf '#!/bin/sh\necho fake-helm\n' > "${WORK}/inst-fixtures/linux-amd64/helm"
chmod +x "${WORK}/inst-fixtures/linux-amd64/helm"
(cd "${WORK}/inst-fixtures" && tar -czf helm-v3.17.1-linux-amd64.tar.gz linux-amd64/helm \
  && sha256sum helm-v3.17.1-linux-amd64.tar.gz > helm-v3.17.1-linux-amd64.tar.gz.sha256sum)
printf '#!/bin/sh\necho fake-flux\n' > "${WORK}/inst-fixtures/flux"
chmod +x "${WORK}/inst-fixtures/flux"
(cd "${WORK}/inst-fixtures" && tar -czf flux_2.7.5_linux_amd64.tar.gz flux \
  && sha256sum flux_2.7.5_linux_amd64.tar.gz > flux_2.7.5_checksums.txt)
cat > "${WORK}/inst-stubs/curl" <<EOF
#!/bin/bash
out="" url=""
while [[ \$# -gt 0 ]]; do
  case "\$1" in
    -o) out="\$2"; shift 2 ;;
    -*) shift ;;
    *) url="\$1"; shift ;;
  esac
done
src="${WORK}/inst-fixtures/\$(basename "\${url}")"
if [[ ! -f "\${src}" ]]; then echo "stub curl: no fixture for \${url}" >&2; exit 22; fi
cp "\${src}" "\${out}"
EOF
chmod +x "${WORK}/inst-stubs/curl"
run_installer() {
  (cd "${P2}" && /usr/bin/env -i PATH="${WORK}/inst-stubs:${WORK}/stubs:/usr/bin:/bin" \
    HOME="${WORK}/home" VOW_NO_PATH_PREFIX=1 VOW_INSTALL_DIR="${WORK}/inst-bin" \
    bash "src/$1" 2>&1)
}
reset_logs
out=$(run_installer installHelm.sh); rc=$?
check_rc "installer: helm verified install succeeds" 0 "${rc}"
check_contains "installer: helm checksum verified" "Verified helm-" "${out}"
reset_logs
out=$(run_installer installFluxCLI.sh); rc=$?
check_rc "installer: flux verified install succeeds" 0 "${rc}"
# Tamper fixture: checksum mismatch must fail closed.
printf 'tampered' >> "${WORK}/inst-fixtures/helm-v3.17.1-linux-amd64.tar.gz"
reset_logs
out=$(run_installer installHelm.sh); rc=$?
check_rc "installer: checksum mismatch fails" 1 "${rc}"
check_contains "installer: mismatch reported" "checksum mismatch" "${out}"
reset_logs
out=$(p2env -- install_k3ai.sh 2>&1); rc=$?
check_rc "installer: k3ai without pin refuses" 1 "${rc}"
reset_logs
out=$(p2env YQ_VERSION=v9.9.9 -- install-yq-go.sh 2>&1); rc=$?
check_rc "installer: yq unpinned version without sha refuses" 1 "${rc}"

echo
echo "== L5: alert_dispatcher.sh honest dispatch =="
reset_logs
out=$(p2env -- alert_dispatcher.sh send --title T --message M --json 2>&1); rc=$?
check_rc "alert: no channels exits nonzero" 1 "${rc}"
check_contains "alert: no channels success false" '"success": false' "${out}"
reset_logs
out=$(p2env ALERT_WEBHOOK_SLACK=https://hooks.example.test/abc \
  -- alert_dispatcher.sh send --title 'T "quoted"' --message 'M \"x\"' --json 2>&1); rc=$?
check_rc "alert: configured channel succeeds" 0 "${rc}"
check_contains "alert: success true" '"success": true' "${out}"
reset_logs
echo 22 > "${WORK}/stubs/curl.rc"
out=$(p2env ALERT_WEBHOOK_SLACK=https://hooks.example.test/abc \
  -- alert_dispatcher.sh send --title T --message M --json 2>&1); rc=$?
check_rc "alert: webhook failure exits nonzero" 1 "${rc}"
check_contains "alert: webhook failure success false" '"success": false' "${out}"
check_contains "alert: failure counted" '"channelsFailed": 1' "${out}"
reset_logs
out=$(p2env -- alert_dispatcher.sh send --severity bogus 2>&1); rc=$?
check_rc "alert: bogus severity rejected" 1 "${rc}"
reset_logs
out=$(p2env -- alert_dispatcher.sh bogus-action 2>&1); rc=$?
check_rc "alert: unknown action exits 1" 1 "${rc}"

echo
echo "== L6: dockerCreds/mksecret credentials via stdin =="
reset_logs
out=$(p2env THIS_NAMESPACE=prod THIS_EXTERNAL_REGISTRY_SECRET=reg-secret \
  THIS_EXTERNAL_REGISTRY_HOST=registry.example.test \
  THIS_EXTERNAL_REGISTRY_USERNAME=robot \
  THIS_EXTERNAL_REGISTRY_PASSWORD=canary-registry-pw \
  -- dockerCreds.sh 2>&1); rc=$?
check_rc "dockerCreds: existing secret succeeds" 0 "${rc}"
check_contains "dockerCreds: existing secret reported by name" \
  "already exists" "${out}"
check_not_contains "dockerCreds: existing secret never dumped" \
  "s3cr3t" "${out}"
reset_logs
echo "get secret" > "${WORK}/stubs/kubectl.fail"
out=$(p2env THIS_NAMESPACE=prod THIS_EXTERNAL_REGISTRY_SECRET=reg-secret \
  THIS_EXTERNAL_REGISTRY_HOST=registry.example.test \
  THIS_EXTERNAL_REGISTRY_USERNAME=robot \
  THIS_EXTERNAL_REGISTRY_PASSWORD=canary-registry-pw \
  -- dockerCreds.sh 2>&1); rc=$?
# get-secret failure injection also blocks apply? apply argv has no
# 'get secret', so creation proceeds via stdin manifest.
check_rc "dockerCreds: creation succeeds" 0 "${rc}"
check_contains "dockerCreds: dockerconfigjson via stdin" \
  "dockerconfigjson" "$(cat "${WORK}/kubectl.stdin.log")"
check_not_contains "dockerCreds: password never in argv" \
  "canary-registry-pw" "$(cat "${WORK}/kubectl.log")"
reset_logs
out=$(p2env THIS_NAMESPACE=prod -- mksecret.sh my-secret token canary-content 2>&1); rc=$?
check_rc "mksecret: creation succeeds" 0 "${rc}"
check_contains "mksecret: content via stdin stringData" \
  "canary-content" "$(cat "${WORK}/kubectl.stdin.log")"
check_not_contains "mksecret: content never in argv" \
  "canary-content" "$(cat "${WORK}/kubectl.log")"
reset_logs
out=$(p2env THIS_NAMESPACE=prod -- mksecret.sh 'bad;name' token x 2>&1); rc=$?
check_rc "mksecret: hostile name rejected" 1 "${rc}"

echo
echo "== L7: secrets_sync.sh honest sync =="
printf 'apiVersion: v1\nkind: Secret\nmetadata:\n  name: vow-secrets\n  namespace: old\nstringData:\n  namespace: keepme\n' \
  > "${WORK}/master-secret.yaml"
reset_logs
out=$(p2env SECRET_FILE="${WORK}/master-secret.yaml" \
  -- secrets_sync.sh --namespaces=prod --dry-run 2>&1); rc=$?
check_rc "secrets-sync: dry-run succeeds" 0 "${rc}"
reset_logs
out=$(p2env SECRET_FILE="${WORK}/master-secret.yaml" \
  -- secrets_sync.sh --namespaces='prod;evil' 2>&1); rc=$?
check_rc "secrets-sync: hostile namespace rejected" 1 "${rc}"
reset_logs
echo "get nodes" > "${WORK}/stubs/kubectl.fail"
out=$(p2env SECRET_FILE="${WORK}/master-secret.yaml" \
  -- secrets_sync.sh --namespaces=prod 2>&1); rc=$?
check_rc "secrets-sync: offline cluster fails" 1 "${rc}"
check_not_contains "secrets-sync: no complete banner offline" \
  "distribution complete" "${out}"
reset_logs
echo "apply -f" > "${WORK}/stubs/kubectl.fail"
out=$(p2env SECRET_FILE="${WORK}/master-secret.yaml" \
  -- secrets_sync.sh --namespaces=prod 2>&1); rc=$?
check_rc "secrets-sync: apply failure exits nonzero" 1 "${rc}"
reset_logs
out=$(p2env SECRET_FILE="${WORK}/master-secret.yaml" \
  -- secrets_sync.sh --namespaces=prod 2>&1); rc=$?
check_rc "secrets-sync: reachable sync succeeds" 0 "${rc}"
check_contains "secrets-sync: complete banner on success" \
  "distribution complete" "${out}"
reset_logs
out=$(p2env -- secrets_sync.sh --bogus-opt 2>&1); rc=$?
check_rc "secrets-sync: unknown option exits 1" 1 "${rc}"

echo
echo "== L8: host2bind/host2cloudflare validation =="
reset_logs
out=$(p2env THIS_DOMAIN=example.test -- host2bind.sh '10.0.0.5;evil' 2>&1); rc=$?
check_rc "host2bind: hostile IP rejected" 1 "${rc}"
reset_logs
out=$(p2env THIS_DOMAIN=example.test -- host2bind.sh 999.1.1.1 2>&1); rc=$?
check_rc "host2bind: octet above 255 rejected" 1 "${rc}"
reset_logs
out=$(p2env THIS_DOMAIN=example.test -- host2bind.sh 10.0.0.5 2>&1); rc=$?
check_rc "host2bind: valid IP succeeds" 0 "${rc}"
check_contains "host2bind: A record emitted" "IN" "${out}"
reset_logs
out=$(p2env -- host2cloudflare.sh 10.0.0.5 2>&1); rc=$?
check_rc "host2cloudflare: missing THIS_DOMAIN fails" 1 "${rc}"
reset_logs
out=$(p2env THIS_DOMAIN=example.test -- host2cloudflare.sh 10.0.0.5 2>&1); rc=$?
check_contains "host2cloudflare: cf tag emitted" "cf-proxied:false" "${out}"

echo
echo "== L12: mkdb.sh validated identifiers, passwords via stdin =="
reset_logs
out=$(p2env THIS_NAMESPACE=prod THIS_NAME=myapp THIS_SECRETS=vow-secrets \
  MKDB_ADMIN_SECRET_KEY=password -- mkdb.sh 'bad;db' appuser canary-db-pw 2>&1); rc=$?
check_rc "mkdb: hostile database name rejected" 1 "${rc}"
reset_logs
out=$(p2env THIS_NAMESPACE=prod THIS_NAME=myapp THIS_SECRETS=vow-secrets \
  MKDB_ADMIN_SECRET_KEY=password -- mkdb.sh appdb appuser canary-db-pw 2>&1); rc=$?
check_rc "mkdb: valid creation succeeds" 0 "${rc}"
check_contains "mkdb: SQL uses psql variable quoting" \
  'CREATE DATABASE :"dbname";' "$(cat "${WORK}/kubectl.stdin.log")"
check_not_contains "mkdb: user password never in argv" \
  "canary-db-pw" "$(cat "${WORK}/kubectl.log")"
check_not_contains "mkdb: admin password never in argv" \
  "s3cr3t-pw" "$(cat "${WORK}/kubectl.log")"
reset_logs
out=$(p2env -- mkdb.sh only-one-arg 2>&1); rc=$?
check_rc "mkdb: wrong arg count exits 1" 1 "${rc}"

echo
echo "== cluster_namespaces.sh: dry-run manifest generation =="
out=$(p2 cluster_namespaces.sh --dry-run 2>&1)
check_contains "namespaces: argo manifest namespace discovered" "name: demo-app" "${out}"
check_contains "namespaces: discovered apps are categorized" "vow.dev/category: app" "${out}"
check_contains "namespaces: flux targetNamespace discovered" "name: web-frontend" "${out}"
# A leaked variable namespace would surface as an extra manifest with
# an empty name (the generating heredoc expands the variable away), so
# pin both the exact count — primary (1) + core (11) + argo demo (1) +
# flux web (1) — and the absence of empty-name manifests.
check "namespaces: manifest count matches discovery" "14" \
  "$(printf '%s\n' "${out}" | grep -c '^kind: Namespace$')"
check "namespaces: no empty-name (leaked variable) manifest" "0" \
  "$(printf '%s\n' "${out}" | grep -c '^  name: *$')"
check_contains "namespaces: primary namespace comes from .env" "name: myapp" "${out}"
check_contains "namespaces: system namespaces get privileged PSS" \
  "pod-security.kubernetes.io/enforce: privileged" "${out}"
check_contains "namespaces: regular namespaces get baseline PSS" \
  "pod-security.kubernetes.io/enforce: baseline" "${out}"

echo
echo "== cd_status.sh: kubectl JSON aggregation =="
reset_logs
out=$(cd "${P2}" && /usr/bin/env -i PATH="${WORK}/stubs:/usr/local/bin:/usr/bin:/bin" \
  bash src/cd_status.sh --json 2>&1); rc=$?
check_rc "cd_status: json mode exits 0" 0 "${rc}"
check_contains "cd_status: argo sync status parsed" '"syncStatus": "Synced"' "${out}"
check_contains "cd_status: argo health parsed" '"healthStatus": "Healthy"' "${out}"
check_contains "cd_status: missing status fields default to Unknown" \
  '"syncStatus": "Unknown"' "${out}"
check_contains "cd_status: missing revision defaults to HEAD" \
  '"targetRevision": "HEAD"' "${out}"
# The ready flag must bind to the RIGHT release: read the first
# "ready" line following each release's name line.
web_ready=$(printf '%s\n' "${out}" | awk '/"name": "web"/{f=1} f&&/"ready":/{print; exit}')
db_ready=$(printf '%s\n' "${out}" | awk '/"name": "db"/{f=1} f&&/"ready":/{print; exit}')
check_contains "cd_status: web release ready flag" '"ready": true' "${web_ready}"
check_contains "cd_status: db release ready flag" '"ready": false' "${db_ready}"
check_contains "cd_status: summary counts argo apps" '"totalArgo": 2' "${out}"
check_contains "cd_status: summary counts flux releases" '"totalFluxReleases": 2' "${out}"
check_contains "cd_status: summary counts kustomizations" '"totalFluxKustomizations": 1' "${out}"
# kubectl-absence case: /usr/bin:/bin is NOT a kubectl-free PATH (GitHub
# runners ship kubectl in /usr/bin), so build a PATH that provably has no
# kubectl in it — only the bash + dirname the script needs before its check.
mkdir -p "${WORK}/nokubectl"
ln -sf "$(command -v bash)" "${WORK}/nokubectl/bash"
ln -sf "$(command -v dirname)" "${WORK}/nokubectl/dirname"
out=$(cd "${P2}" && /usr/bin/env -i PATH="${WORK}/nokubectl" bash src/cd_status.sh 2>&1); rc=$?
check_rc "cd_status: missing kubectl exits 1" 1 "${rc}"
check_contains "cd_status: missing kubectl is reported" \
  "Error: kubectl is not available in PATH" "${out}"

echo
echo "== util.bash secret_getter + getRandomNS.sh =="
reset_logs
out=$(cd "${P2}" && /usr/bin/env -i PATH="${WORK}/stubs:/usr/bin:/bin" \
  bash -c 'source src/util.bash; secret_getter prod-ns my-secret password' 2>&1)
check "secret_getter: base64-decodes the requested key" "s3cr3t-pw" "${out}"
check_contains "secret_getter: kubectl query shape" \
  "get secret -n prod-ns my-secret -o json" "$(cat "${WORK}/kubectl.log")"
out=$(cd "${P2}" && /usr/bin/env -i PATH="${WORK}/stubs:/usr/bin:/bin" \
  bash -c 'source src/util.bash; secret_getter only two' 2>&1); rc=$?
check_rc "secret_getter: wrong arg count exits 1" 1 "${rc}"
check_contains "secret_getter: wrong args are reported" "wrong args 2" "${out}"
out=$(cd "${P2}" && /usr/bin/env -i PATH="${WORK}/stubs:/usr/bin:/bin" \
  bash -c 'source src/util.bash; secret_getter prod-ns my-secret "*"' 2>&1)
check "secret_getter: '*' key does not dump all values" "" "${out}"
out=$(cd "${P2}" && /usr/bin/env -i PATH="${WORK}/stubs:/usr/bin:/bin" \
  bash -c 'source src/util.bash; secret_getter prod-ns my-secret "password|keys"' 2>&1)
check "secret_getter: jq-pipe key does not execute jq" "" "${out}"
out=$(p2 getRandomNS.sh 2>&1)
expected_ns=$(printf '%s\n' '--forwarder=1.0.0.1 \' '--forwarder=1.1.1.1 \' \
  '--forwarder=8.8.8.8 \' '--forwarder=9.9.9.9 \' | sort)
check "getRandomNS: every csv row becomes a forwarder flag" \
  "${expected_ns}" "$(printf '%s\n' "${out}" | sort)"

echo
echo "shell tests: ${PASS} passed, ${FAIL} failed"
[[ "${FAIL}" -eq 0 ]]
