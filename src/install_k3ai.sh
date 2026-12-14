#!/usr/bin/env bash
# Install k3ai from a pinned release. Upstream publishes no checksum
# file we can pin against, so K3AI_VERSION and K3AI_SHA256 (digest of
# the release tarball, obtained out of band) are both required;
# without them this refuses rather than installing unverified code.
set -euo pipefail
if [[ "${VOW_NO_PATH_PREFIX:-}" != "1" ]]; then
  export PATH="/usr/local/bin:/usr/local/sbin:/usr/bin:/usr/sbin:/bin:/sbin:${PATH}"
fi
VERSION="${K3AI_VERSION:-}"
EXPECTED="${K3AI_SHA256:-}"
INSTALL_DIR="${VOW_INSTALL_DIR:-/usr/local/bin}"
if [[ -z "${VERSION}" || -z "${EXPECTED}" ]]; then
  echo "Error: set K3AI_VERSION (e.g. 1.2.3) and K3AI_SHA256 (tarball digest from a trusted source)." >&2
  echo "No upstream checksum is pinned for k3ai; refusing unverified install." >&2
  exit 1
fi
if [[ ! "${VERSION}" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "Error: K3AI_VERSION '${VERSION}' is not a pinned release version." >&2
  exit 1
fi
if [[ ! "${EXPECTED}" =~ ^[0-9a-f]{64}$ ]]; then
  echo "Error: K3AI_SHA256 must be a 64-char hex digest." >&2
  exit 1
fi
case "$(uname -m)" in
  x86_64) ARCH="amd64" ;;
  *) echo "Error: k3ai installer supports amd64 only (got $(uname -m))." >&2; exit 1 ;;
esac
ARTIFACT="k3ai-core_${VERSION}_linux_${ARCH}.tar.gz"
TMP_DIR="$(mktemp -d)"
trap 'rm -rf \"${TMP_DIR}\"' EXIT
echo "Downloading ${ARTIFACT}..."
curl -fsSL "https://github.com/kf5i/k3ai-core/releases/download/v${VERSION}/${ARTIFACT}" -o "${TMP_DIR}/${ARTIFACT}"
ACTUAL="$(sha256sum "${TMP_DIR}/${ARTIFACT}" | awk '{print $1}')"
if [[ "${ACTUAL}" != "${EXPECTED}" ]]; then
  echo "Error: k3ai checksum mismatch: expected ${EXPECTED}, got ${ACTUAL}. Refusing to install." >&2
  exit 1
fi
echo "Verified ${ARTIFACT} (sha256 ${ACTUAL})"
tar -xzf "${TMP_DIR}/${ARTIFACT}" -C "${TMP_DIR}"
mkdir -p "${INSTALL_DIR}" 2>/dev/null || true
if [[ -w "${INSTALL_DIR}" ]]; then
  install -m 0755 "${TMP_DIR}/k3ai" "${INSTALL_DIR}/k3ai"
else
  sudo install -m 0755 "${TMP_DIR}/k3ai" "${INSTALL_DIR}/k3ai"
fi
echo "k3ai ${VERSION} installed to ${INSTALL_DIR}/k3ai"
