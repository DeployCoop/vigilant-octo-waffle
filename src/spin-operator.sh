#!/usr/bin/env bash
THIS_THING=spin-operator
source src/common.sh
# https://www.spinkube.dev/docs/ — SpinKube spin-operator v0.6.1.
# The Wasm runtime the wasm studio deploys against: its catalog
# expects RuntimeClass `wasmtime-spin-v2`, which SpinKube creates
# (see argo/spin-operator/argocd.yaml for the full reasoning).
# Requires cert-manager first (webhook Certificate/Issuer) and
# runtime-class-manager (which owns the wasmtime-spin-v2
# RuntimeClass) — both declared as registry dependencies.

main () {
  set -eu
  # CRDs + SpinAppExecutor FIRST: the chart bundles no CRDs, and the
  # executor CR needs its CRD to exist before it can be applied.
  # Deliberately NOT the release's spin-operator.runtime-class.yaml
  # (handler `spin`): runtime-class-manager owns the wasmtime-spin-v2
  # RuntimeClass with handler `spin-v2`, and applying the release
  # file would overwrite it with a handler nothing serves.
  initializer "${this_cwd}/init/${THIS_THING}"
  argoRunner "${THIS_THING}"
}
time main
