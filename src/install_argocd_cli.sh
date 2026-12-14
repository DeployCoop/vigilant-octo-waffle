#!/usr/bin/env bash
# Install argocd from a pinned release with checksum verification.
# Never pipes a remote script to a shell.
set -euo pipefail
if [[ "${VOW_NO_PATH_PREFIX:-}" != "1" ]]; then
  export PATH="/usr/local/bin:/usr/local/sbin:/usr/bin:/usr/sbin:/bin:/sbin:${PATH}"
fi
VERSION="${ARGOCD_VERSION:-v2.14.0}"
INSTALL_DIR="${VOW_INSTALL_DIR:-/usr/local/bin}"
if [[ ! "${VERSION}" =~ ^v?[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "Error: ARGOCD_VERSION '${VERSION}' is not a pinned release version." >&2
  exit 1
fi
case "$(uname -m)" in
  x86_64) ARCH="amd64" ;;
  aarch64|arm64) ARCH="arm64" ;;
  *) echo "Error: unsupported architecture $(uname -m)." >&2; exit 1 ;;
esac
ARTIFACT="argocd-linux-${ARCH}"
CHECKSUM_FILE="argocd-checksums.txt"
TMP_DIR="$(mktemp -d)"
trap 'rm -rf \"${TMP_DIR}\"' EXIT
echo "Downloading ${ARTIFACT} (${VERSION})..."
curl -fsSL "https://github.com/argoproj/argo-cd/releases/download/${VERSION}/${ARTIFACT}" -o "${TMP_DIR}/${ARTIFACT}"
curl -fsSL "https://github.com/argoproj/argo-cd/releases/download/${VERSION}/${CHECKSUM_FILE}" -o "${TMP_DIR}/${CHECKSUM_FILE}"
EXPECTED="$(awk -v n="${ARTIFACT}" '$2 == n || $2 == "*" n {print $1}' "${TMP_DIR}/${CHECKSUM_FILE}" | head -n 1)"
if [[ -z "${EXPECTED}" ]]; then
  # Sidecar files may contain only the digest.
  EXPECTED="$(awk 'NR == 1 {print $1}' "${TMP_DIR}/${CHECKSUM_FILE}")"
  if [[ ! "${EXPECTED}" =~ ^[0-9a-f]{64}$ ]]; then
    echo "Error: no checksum entry for '${ARTIFACT}'; refusing to install unverified argocd." >&2
    exit 1
  fi
fi
ACTUAL="$(sha256sum "${TMP_DIR}/${ARTIFACT}" | awk '{print $1}')"
if [[ "${ACTUAL}" != "${EXPECTED}" ]]; then
  echo "Error: argocd checksum mismatch: expected ${EXPECTED}, got ${ACTUAL}. Refusing to install." >&2
  exit 1
fi
echo "Verified ${ARTIFACT} (sha256 ${ACTUAL})"
cp "${TMP_DIR}/${ARTIFACT}" "${TMP_DIR}/argocd"
mkdir -p "${INSTALL_DIR}" 2>/dev/null || true
if [[ -w "${INSTALL_DIR}" ]]; then
  install -m 0755 "${TMP_DIR}/argocd" "${INSTALL_DIR}/argocd"
else
  sudo install -m 0755 "${TMP_DIR}/argocd" "${INSTALL_DIR}/argocd"
fi
echo "argocd ${VERSION} installed to ${INSTALL_DIR}/argocd"
