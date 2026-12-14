#!/usr/bin/env bash
set -euo pipefail
# TODO(M5): pin a sha256 for install.sh and verify before executing;
# no checksum is published in-repo, so none is fabricated here.
OLM_VERSION="v0.46.0"
curl -fsSL "https://github.com/operator-framework/operator-lifecycle-manager/releases/download/${OLM_VERSION}/install.sh" | bash -s "${OLM_VERSION}"
