#!/usr/bin/env bash
# Install flux from a pinned release with checksum verification.
# Never pipes a remote script to a shell.
set -euo pipefail
if [[ "${VOW_NO_PATH_PREFIX:-}" != "1" ]]; then
  export PATH="/usr/local/bin:/usr/local/sbin:/usr/bin:/usr/sbin:/bin:/sbin:${PATH}"
fi
VERSION="${FLUX_VERSION:-2.7.5}"
INSTALL_DIR="${VOW_INSTALL_DIR:-/usr/local/bin}"
if [[ ! "${VERSION}" =~ ^v?[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "Error: FLUX_VERSION '${VERSION}' is not a pinned release version." >&2
  exit 1
fi
case "$(uname -m)" in
  x86_64) ARCH="amd64" ;;
  aarch64|arm64) ARCH="arm64" ;;
  *) echo "Error: unsupported architecture $(uname -m)." >&2; exit 1 ;;
esac
ARTIFACT="flux_${VERSION}_linux_${ARCH}.tar.gz"
CHECKSUM_FILE="flux_${VERSION}_checksums.txt"
TMP_DIR="$(mktemp -d)"
trap 'rm -rf \"${TMP_DIR}\"' EXIT
echo "Downloading ${ARTIFACT} (${VERSION})..."
curl -fsSL "https://github.com/fluxcd/flux2/releases/download/v${VERSION}/${ARTIFACT}" -o "${TMP_DIR}/${ARTIFACT}"
curl -fsSL "https://github.com/fluxcd/flux2/releases/download/v${VERSION}/${CHECKSUM_FILE}" -o "${TMP_DIR}/${CHECKSUM_FILE}"
EXPECTED="$(awk -v n="${ARTIFACT}" '$2 == n || $2 == "*" n {print $1}' "${TMP_DIR}/${CHECKSUM_FILE}" | head -n 1)"
if [[ -z "${EXPECTED}" ]]; then
  # Sidecar files may contain only the digest.
  EXPECTED="$(awk 'NR == 1 {print $1}' "${TMP_DIR}/${CHECKSUM_FILE}")"
  if [[ ! "${EXPECTED}" =~ ^[0-9a-f]{64}$ ]]; then
    echo "Error: no checksum entry for '${ARTIFACT}'; refusing to install unverified flux." >&2
    exit 1
  fi
fi
ACTUAL="$(sha256sum "${TMP_DIR}/${ARTIFACT}" | awk '{print $1}')"
if [[ "${ACTUAL}" != "${EXPECTED}" ]]; then
  echo "Error: flux checksum mismatch: expected ${EXPECTED}, got ${ACTUAL}. Refusing to install." >&2
  exit 1
fi
echo "Verified ${ARTIFACT} (sha256 ${ACTUAL})"
tar -xzf "${TMP_DIR}/${ARTIFACT}" -C "${TMP_DIR}" flux
mkdir -p "${INSTALL_DIR}" 2>/dev/null || true
if [[ -w "${INSTALL_DIR}" ]]; then
  install -m 0755 "${TMP_DIR}/flux" "${INSTALL_DIR}/flux"
else
  sudo install -m 0755 "${TMP_DIR}/flux" "${INSTALL_DIR}/flux"
fi
echo "flux ${VERSION} installed to ${INSTALL_DIR}/flux"
