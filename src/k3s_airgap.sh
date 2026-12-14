#!/usr/bin/env bash
# ==============================================================================
# src/k3s_airgap.sh - Air-Gapped & Disconnected Cluster Deployment Engine
# ==============================================================================
# Builds self-contained offline installation bundles with binaries, airgap
# image archives (.tar.zst), and local installers for airgapped environments.
# ==============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [[ "${VOW_NO_PATH_PREFIX:-}" != "1" ]]; then
  export PATH="/usr/local/bin:/usr/local/sbin:/usr/bin:/usr/sbin:/bin:/sbin:${PATH}"
fi

DEFAULT_VERSION="v1.32.13+k3s1"
DEFAULT_ARCH="amd64"
OUTPUT_DIR="${SCRIPT_DIR}/../dist/airgap"

usage() {
  cat << 'EOF'
Usage: ./src/k3s_airgap.sh <action> [options]

Air-gapped and offline deployment bundle generator for K3s.

Actions:
  bundle [version]              Download and package offline installer bundle
  install [bundle-path]         Install K3s locally from an unpacked offline bundle
  list [version]                List container images and binaries required for airgap
  status                        Check local airgap staging cache status

Options:
      --version <tag>           Target K3s version (default: v1.32.13+k3s1)
      --arch <amd64|arm64>      Target CPU architecture (default: amd64)
      --output <dir>            Output directory for bundle (default: dist/airgap)
      --include-copilot         Include Ollama & AI container images in bundle
      --dry-run                 Simulate bundle download steps without pulling files
      --json                    Output metadata in structured JSON format
  -h, --help                    Show this help message

Examples:
  # Generate airgap bundle for v1.32.13+k3s1:
  ./src/k3s_airgap.sh bundle v1.32.13+k3s1

  # Dry-run inspection of airgap payload:
  ./src/k3s_airgap.sh bundle --dry-run --json

  # Install on an air-gapped machine:
  ./src/k3s_airgap.sh install ./k3s-airgap-bundle-v1.32.13+k3s1-amd64
EOF
}

check_root() {
  if [[ $(id -u) -ne 0 ]]; then
    SUDO="sudo"
  else
    SUDO=""
  fi
}

# H1: verify a downloaded artifact against the release checksum
# file. Missing entry or mismatch fails closed — the bundle is
# installed as root on disconnected machines.
verify_against_checksums() {
  local file="$1"
  local asset_name="$2"
  local checksum_file="$3"
  local expected
  expected=$(awk -v n="${asset_name}" '$2 == n || $2 == "*" n {print $1}' "${checksum_file}" | head -n 1)
  if [[ -z "${expected}" ]]; then
    echo "Error: no checksum entry for '${asset_name}' in ${checksum_file}; refusing to bundle unverified artifact." >&2
    return 1
  fi
  local actual
  actual=$(sha256sum "${file}" | awk '{print $1}')
  if [[ "${actual}" != "${expected}" ]]; then
    echo "Error: checksum mismatch for '${asset_name}': expected ${expected}, got ${actual}. Refusing to bundle." >&2
    return 1
  fi
  echo "✓ Verified ${asset_name} (sha256 ${actual})"
}

cmd_bundle() {
  local version="${VERSION:-$DEFAULT_VERSION}"
  local arch="${ARCH:-$DEFAULT_ARCH}"
  local out_dir="${OUTPUT_DIR}"
  local dry_run="${DRY_RUN:-false}"

  # Version/arch reach filesystem paths and URLs; validate first.
  if [[ ! "${version}" =~ ^v[0-9]+\.[0-9]+\.[0-9]+\+k3s[0-9]+$ ]]; then
    echo "Error: version '${version}' must look like v1.32.13+k3s1." >&2
    exit 1
  fi
  local binary_asset
  case "${arch}" in
    amd64) binary_asset="k3s" ;;
    arm64) binary_asset="k3s-arm64" ;;
    *)
      echo "Error: arch '${arch}' is not supported (amd64|arm64)." >&2
      exit 1
      ;;
  esac

  local encoded_version
  encoded_version=$(echo "${version}" | sed 's/+/%2B/g')

  local bundle_name="k3s-airgap-bundle-${version//+/_}-${arch}"
  local stage_dir="${out_dir}/${bundle_name}"

  echo "============================================================"
  echo "Building K3s Air-Gapped Deployment Bundle"
  echo "============================================================"
  echo "Version       : ${version}"
  echo "Architecture  : ${arch}"
  echo "Bundle Name   : ${bundle_name}"
  echo "Output Directory: ${stage_dir}"
  echo "============================================================"

  if [[ "${dry_run}" == "true" ]]; then
    echo "--- [Dry-Run] Download Targets ---"
    echo "1. Binary      : https://github.com/k3s-io/k3s/releases/download/${encoded_version}/${binary_asset}"
    echo "2. Images      : https://github.com/k3s-io/k3s/releases/download/${encoded_version}/k3s-airgap-images-${arch}.tar.zst"
    echo "3. Installer   : https://raw.githubusercontent.com/k3s-io/k3s/${encoded_version}/install.sh (pinned; no upstream checksum, digest recorded in bundle SHA256SUMS)"
    echo "4. Checksums   : https://github.com/k3s-io/k3s/releases/download/${encoded_version}/sha256sum-${arch}.txt"
    if [[ "${INCLUDE_COPILOT}" == "true" ]]; then
      echo "5. Copilot/AI  : ollama/ollama:latest, vllm/vllm-openai:latest"
    fi
    echo "✓ Dry-run completed."
    if [[ "${JSON_OUTPUT}" == "true" ]]; then
      cat << EOF
{
  "version": "${version}",
  "arch": "${arch}",
  "bundleName": "${bundle_name}",
  "dryRun": true,
  "artifacts": [
    "k3s",
    "k3s-airgap-images-${arch}.tar.zst",
    "install.sh",
    "install_offline.sh"
  ]
}
EOF
    fi
    return 0
  fi

  mkdir -p "${stage_dir}/images"
  mkdir -p "${stage_dir}/bin"

  local release_base="https://github.com/k3s-io/k3s/releases/download/${encoded_version}"

  echo "==> Downloading release checksums (sha256sum-${arch}.txt)..."
  curl -fL "${release_base}/sha256sum-${arch}.txt" -o "${stage_dir}/sha256sum-${arch}.txt"

  echo "==> Downloading K3s release binary (${version})..."
  curl -fL "${release_base}/${binary_asset}" -o "${stage_dir}/bin/k3s"
  verify_against_checksums "${stage_dir}/bin/k3s" "${binary_asset}" "${stage_dir}/sha256sum-${arch}.txt"
  chmod +x "${stage_dir}/bin/k3s"

  # The installer has no entry in the release checksum file (known
  # gap, flagged in the PR): fetch it pinned to the release tag
  # instead of floating get.k3s.io, and record its digest in the
  # bundle SHA256SUMS that install_offline.sh verifies before
  # executing it as root.
  echo "==> Downloading K3s install script pinned to ${version}..."
  curl -fL "https://raw.githubusercontent.com/k3s-io/k3s/${encoded_version}/install.sh" -o "${stage_dir}/install.sh"
  chmod +x "${stage_dir}/install.sh"

  echo "==> Downloading official K3s airgap images archive..."
  local images_asset="k3s-airgap-images-${arch}.tar.zst"
  if ! curl -fL "${release_base}/${images_asset}" -o "${stage_dir}/images/${images_asset}"; then
    images_asset="k3s-airgap-images-${arch}.tar.gz"
    curl -fL "${release_base}/${images_asset}" -o "${stage_dir}/images/${images_asset}"
  fi
  verify_against_checksums "${stage_dir}/images/${images_asset}" "${images_asset}" "${stage_dir}/sha256sum-${arch}.txt"

  echo "==> Recording bundle checksums (SHA256SUMS)..."
  (cd "${stage_dir}" && sha256sum bin/k3s install.sh "images/${images_asset}" > SHA256SUMS)

  echo "==> Generating self-contained install_offline.sh installer..."
  cat << 'EOF' > "${stage_dir}/install_offline.sh"
#!/usr/bin/env bash
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [[ $(id -u) -ne 0 ]]; then
  echo "Error: install_offline.sh must be run as root (or with sudo)." >&2
  exit 1
fi

echo "==> Verifying bundle checksums before installing as root..."
if [[ ! -f "${DIR}/SHA256SUMS" ]]; then
  echo "Error: SHA256SUMS missing from bundle; refusing to install unverified artifacts." >&2
  exit 1
fi
(cd "${DIR}" && sha256sum -c SHA256SUMS)

echo "==> Installing K3s binary to /usr/local/bin/k3s..."
cp -f "${DIR}/bin/k3s" /usr/local/bin/k3s
chmod 755 /usr/local/bin/k3s

echo "==> Pre-loading container images into /var/lib/rancher/k3s/agent/images/..."
mkdir -p /var/lib/rancher/k3s/agent/images/
cp -f "${DIR}"/images/* /var/lib/rancher/k3s/agent/images/

echo "==> Executing offline K3s installation..."
export INSTALL_K3S_SKIP_DOWNLOAD=true
export INSTALL_K3S_BIN_DIR="/usr/local/bin"

"${DIR}/install.sh" "$@"

echo "✓ Airgapped K3s installation successfully completed!"
EOF
  chmod +x "${stage_dir}/install_offline.sh"

  echo "==> Packaging final tarball..."
  tar -czf "${out_dir}/${bundle_name}.tar.gz" -C "${out_dir}" "${bundle_name}"

  echo "============================================================"
  echo "✓ Airgap Bundle Created: ${out_dir}/${bundle_name}.tar.gz"
  echo "  Unpack and run ./install_offline.sh on disconnected machines."
  echo "============================================================"

  if [[ "${JSON_OUTPUT}" == "true" ]]; then
    cat << EOF
{
  "version": "${version}",
  "arch": "${arch}",
  "bundleFile": "${out_dir}/${bundle_name}.tar.gz",
  "stageDir": "${stage_dir}",
  "success": true
}
EOF
  fi
}

cmd_install() {
  local bundle_dir="${1:-}"

  if [[ -z "${bundle_dir}" ]]; then
    echo "Error: Bundle directory required (e.g. ./dist/airgap/k3s-airgap-bundle-...)." >&2
    exit 1
  fi

  if [[ -f "${bundle_dir}/install_offline.sh" ]]; then
    check_root
    ${SUDO} "${bundle_dir}/install_offline.sh"
  else
    echo "Error: ${bundle_dir}/install_offline.sh not found." >&2
    exit 1
  fi
}

ACTION="${1:-status}"
shift || true

VERSION="${DEFAULT_VERSION}"
ARCH="${DEFAULT_ARCH}"
DRY_RUN="false"
JSON_OUTPUT="false"
INCLUDE_COPILOT="false"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --version)
      VERSION="$2"
      shift 2
      ;;
    --arch)
      ARCH="$2"
      shift 2
      ;;
    --output)
      OUTPUT_DIR="$2"
      shift 2
      ;;
    --dry-run)
      DRY_RUN="true"
      shift
      ;;
    --include-copilot)
      INCLUDE_COPILOT="true"
      shift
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
  bundle)
    if [[ -n "${TARGET_ARG:-}" ]]; then
      VERSION="${TARGET_ARG}"
    fi
    cmd_bundle
    ;;
  install)
    cmd_install "${TARGET_ARG:-}"
    ;;
  status|list)
    DRY_RUN="true"
    cmd_bundle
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
