#!/usr/bin/env bash
# Build the wasm-hello Spin module and push it to the local kind
# registry as the image the wasm studio deploys:
#   localhost:5001/wasm/wasm-hello:v1.0.0
#
#   ./build.sh
#
# Steps: install the Spin CLI (pinned release, sha256-verified —
# the Hubble pattern in src/k3s_cni.sh), check for cargo and the
# wasm32-wasip1 target, `spin build`, then `spin registry push`.
# The push needs --insecure: the kind registry serves plain HTTP,
# and Spin's `--insecure` selects the HTTP protocol (spin 2.7.0
# crates/oci/src/client.rs `build_config`). After pushing, the
# script verifies the tag the same way the studio does — the
# registry's /v2/wasm/wasm-hello/tags/list endpoint
# (packages/orchestrator/src/wasm.ts `defaultImageTagExists`).
#
# No cluster, kubectl, or docker is needed here: `spin registry
# push` speaks OCI directly. What IS needed on this machine:
# cargo + the wasm32-wasip1 Rust target, and a registry listening
# on localhost:5001 (the kind local registry from #163).
# If any of those is missing the script fails with a plain message
# instead of pretending the build happened.
#
# Env overrides:
#   SPIN_INSTALL_DIR   where the spin binary goes
#                      (default: $HOME/.local/bin)
set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
IMAGE="localhost:5001/wasm/wasm-hello:v1.0.0"
MODULE_ID="wasm-hello"

# Spin CLI 2.7.0 — the latest Spin 2.x release (Spin 3+/4+ target
# the Spin 3 app format; the cluster's runtime is the Spin 2-era
# containerd-shim-spin v0.28.0 behind RuntimeClass
# wasmtime-spin-v2, so the module is built with the 2.x CLI).
# Hashes are from the release's own checksums-v2.7.0.txt asset
# (github.com/spinframework/spin/releases/tag/v2.7.0), cross-checked
# by downloading both tarballs.
SPIN_VERSION="2.7.0"
SPIN_SHA256_AMD64="9d49b1adebd042ed8e02e354390ee07bf52fedbf0d517f0411bbb16a6c609e90"
SPIN_SHA256_ARM64="30a56088611b7a81b5cd0bb020c014a98897e3a35f0b10873123e2125a9d9742"

INSTALL_DIR="${SPIN_INSTALL_DIR:-${HOME}/.local/bin}"

fail() {
  printf 'build.sh: ERROR: %s\n' "$*" >&2
  exit 1
}

need() {
  command -v "$1" >/dev/null 2>&1 || fail "required tool '$1' is not on PATH"
}

install_spin() {
  local arch sha256
  case "$(uname -m)" in
    x86_64|amd64)
      arch="amd64"
      sha256="${SPIN_SHA256_AMD64}"
      ;;
    aarch64|arm64)
      arch="arm64"
      sha256="${SPIN_SHA256_ARM64}"
      ;;
    *)
      fail "unsupported architecture '$(uname -m)' for the Spin CLI download (amd64/arm64 only)"
      ;;
  esac

  if command -v spin >/dev/null 2>&1; then
    if spin --version 2>/dev/null | grep -q "spin ${SPIN_VERSION}"; then
      printf 'Spin CLI %s already installed (%s).\n' "${SPIN_VERSION}" "$(command -v spin)"
      return 0
    fi
    printf 'A different spin is on PATH (%s); installing %s to %s.\n' \
      "$(spin --version 2>/dev/null | head -1)" "${SPIN_VERSION}" "${INSTALL_DIR}"
  fi

  need curl
  need sha256sum
  need tar

  local url="https://github.com/spinframework/spin/releases/download/v${SPIN_VERSION}/spin-v${SPIN_VERSION}-linux-${arch}.tar.gz"
  local tmp_dir
  tmp_dir="$(mktemp -d)"
  trap 'rm -rf "${tmp_dir}"' EXIT

  printf 'Downloading Spin CLI v%s (%s)...\n' "${SPIN_VERSION}" "${arch}"
  curl -fsSL -o "${tmp_dir}/spin.tar.gz" "${url}"
  printf '%s  %s\n' "${sha256}" "${tmp_dir}/spin.tar.gz" | sha256sum -c - \
    || fail "Spin CLI checksum mismatch (expected ${sha256})"
  tar -xzf "${tmp_dir}/spin.tar.gz" -C "${tmp_dir}"
  mkdir -p "${INSTALL_DIR}"
  install -m 755 "${tmp_dir}/spin" "${INSTALL_DIR}/spin"
  printf 'Spin CLI installed to %s/spin\n' "${INSTALL_DIR}"
  trap - EXIT
  rm -rf "${tmp_dir}"

  case ":${PATH}:" in
    *":${INSTALL_DIR}:"*) ;;
    *) printf 'NOTE: %s is not on PATH; add it or invoke %s/spin directly.\n' "${INSTALL_DIR}" "${INSTALL_DIR}" ;;
  esac
  export PATH="${INSTALL_DIR}:${PATH}"
}

check_rust() {
  need cargo
  if ! rustup target list --installed 2>/dev/null | grep -qx "wasm32-wasip1"; then
    if command -v rustup >/dev/null 2>&1; then
      printf 'Adding Rust target wasm32-wasip1...\n'
      rustup target add wasm32-wasip1
    else
      fail "Rust target wasm32-wasip1 is not installed and rustup is not available — run 'rustup target add wasm32-wasip1' (or install a Rust toolchain with the target) and retry"
    fi
  fi
}

main() {
  cd "${APP_DIR}"
  install_spin
  spin --version
  check_rust

  printf 'Building module %s...\n' "${MODULE_ID}"
  spin build

  local wasm_path="target/wasm32-wasip1/release/wasm_hello.wasm"
  [[ -f "${wasm_path}" ]] || fail "spin build did not produce ${wasm_path}"
  printf 'Built %s (%s bytes).\n' "${wasm_path}" "$(wc -c <"${wasm_path}" | tr -d ' ')"

  printf 'Pushing %s (plain HTTP: kind local registry)...\n' "${IMAGE}"
  spin registry push --insecure "${IMAGE}"

  # The studio refuses to deploy unless this tag is listed; check
  # the same endpoint it queries, fail closed when it is not there.
  need curl
  local tags
  tags="$(curl -fsSL "http://localhost:5001/v2/wasm/${MODULE_ID}/tags/list")" \
    || fail "pushed ${IMAGE} but the registry tags-list endpoint is unreachable — is the kind registry (localhost:5001) running?"
  case "${tags}" in
    *'v1.0.0'*) ;;
    *) fail "pushed ${IMAGE} but tag v1.0.0 is not listed by the registry (got: ${tags})" ;;
  esac
  printf 'Verified: %s is in the local registry. Deploy it via the wasm studio (serviceId %s).\n' "${IMAGE}" "${MODULE_ID}"
}

main "$@"
