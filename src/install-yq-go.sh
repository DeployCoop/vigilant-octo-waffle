#!/usr/bin/env bash
# Install yq from a pinned release binary with checksum verification.
# Default pin matches CI (.github/workflows/ci.yml); bump together.
set -euo pipefail
if [[ "${VOW_NO_PATH_PREFIX:-}" != "1" ]]; then
  export PATH="/usr/local/bin:/usr/local/sbin:/usr/bin:/usr/sbin:/bin:/sbin:${PATH}"
fi
VERSION="${YQ_VERSION:-v4.44.5}"
INSTALL_DIR="${VOW_INSTALL_DIR:-/usr/local/bin}"
if [[ ! "${VERSION}" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "Error: YQ_VERSION '${VERSION}' is not a pinned release tag." >&2
  exit 1
fi
case "$(uname -m)" in
  x86_64) ARCH="amd64" ;;
  aarch64|arm64) ARCH="arm64" ;;
  *) echo "Error: unsupported architecture $(uname -m)." >&2; exit 1 ;;
esac
# Known digest is for the default pin on amd64 (from CI). Any other
# version/arch must supply YQ_SHA256 explicitly; fail closed.
EXPECTED="${YQ_SHA256:-}"
if [[ -z "${EXPECTED}" ]]; then
  if [[ "${VERSION}" == "v4.44.5" && "${ARCH}" == "amd64" ]]; then
    EXPECTED="638c4b251c49201fc94b598834b715f8f1c6e9b1854d2820772d2c79f0289002"
  else
    echo "Error: no pinned checksum for yq ${VERSION}/${ARCH}; set YQ_SHA256 from the release checksums file." >&2
    exit 1
  fi
fi
if [[ ! "${EXPECTED}" =~ ^[0-9a-f]{64}$ ]]; then
  echo "Error: YQ_SHA256 must be a 64-char hex digest." >&2
  exit 1
fi
TMP_DIR="$(mktemp -d)"
trap 'rm -rf \"${TMP_DIR}\"' EXIT
ARTIFACT="yq_linux_${ARCH}"
echo "Downloading ${ARTIFACT} (${VERSION})..."
curl -fsSL "https://github.com/mikefarah/yq/releases/download/${VERSION}/${ARTIFACT}" -o "${TMP_DIR}/yq"
ACTUAL="$(sha256sum "${TMP_DIR}/yq" | awk '{print $1}')"
if [[ "${ACTUAL}" != "${EXPECTED}" ]]; then
  echo "Error: yq checksum mismatch: expected ${EXPECTED}, got ${ACTUAL}. Refusing to install." >&2
  exit 1
fi
echo "Verified ${ARTIFACT} (sha256 ${ACTUAL})"
mkdir -p "${INSTALL_DIR}" 2>/dev/null || true
if [[ -w "${INSTALL_DIR}" ]]; then
  install -m 0755 "${TMP_DIR}/yq" "${INSTALL_DIR}/yq"
else
  sudo install -m 0755 "${TMP_DIR}/yq" "${INSTALL_DIR}/yq"
fi
echo "yq ${VERSION} installed to ${INSTALL_DIR}/yq"
