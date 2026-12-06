#!/usr/bin/env bash
THIS_THING=runtime-class-manager
source src/common.sh
# https://github.com/spinframework/runtime-class-manager — v0.2.0.
# Installs the containerd-shim-spin Wasm shim onto nodes and creates
# the `wasmtime-spin-v2` RuntimeClass the wasm studio deploys
# against (see argo/runtime-class-manager/argocd.yaml). Run this
# BEFORE src/spin-operator.sh. It also installs the wasmedge-v1 Shim
# (init/runtime-class-manager/wasmedge-v1-shim.yaml), which creates
# the `wasmedge` RuntimeClass the studio's wasm-auth-filter needs —
# src/wasmedge.sh is the standalone path for that Shim alone.

main () {
  set -eu
  argoRunner "${THIS_THING}"
  # The Shim CRs need the CRD the chart bundles; ArgoCD syncs
  # asynchronously, so if this apply fails with "no matches for
  # kind Shim", re-run once the app has synced.
  initializer "${this_cwd}/init/${THIS_THING}"
  # The Shims select nodes labelled `spin=true` / `wasmedge=true`
  # (the docs' required step); on this single-node local cluster
  # `--all` is every node.
  # Unproven on live k3s: runtime-class-manager patches the node's
  # containerd config, and k3s manages its own containerd — the
  # first live install will show whether that just works.
  kubectl label node --all spin=true --overwrite
  kubectl label node --all wasmedge=true --overwrite
}
time main
