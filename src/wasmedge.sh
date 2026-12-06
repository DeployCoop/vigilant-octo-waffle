#!/usr/bin/env bash
THIS_THING=wasmedge
source src/common.sh
# https://github.com/containerd/runwasi — runwasi containerd-shim-wasmedge v0.6.1.
# The WasmEdge runtime for the wasm studio: its catalog deploys
# wasm-auth-filter against RuntimeClass `wasmedge`, which only exists
# once this Shim is installed (see
# init/runtime-class-manager/wasmedge-v1-shim.yaml for why the Shim
# is named `wasmedge-v1` while the RuntimeClass is `wasmedge`).
# Requires runtime-class-manager first (src/runtime-class-manager.sh):
# the Shim CR needs the CRD its chart bundles and the controller to
# reconcile it — declared as a registry dependency. Running
# runtime-class-manager.sh also installs this Shim (it applies the
# whole init/runtime-class-manager dir); this script is the
# standalone path for the wasmedge runtime on its own.

main () {
  set -eu
  # The Shim CR needs the CRD the chart bundles; if this apply fails
  # with "no matches for kind Shim", install runtime-class-manager
  # first (or re-run once its app has synced).
  kubectl apply -f "${this_cwd}/init/runtime-class-manager/wasmedge-v1-shim.yaml"
  # The Shim selects nodes labelled `wasmedge=true`; on this
  # single-node local cluster `--all` is every node. Unproven on
  # live k3s, same as the spin-v2 Shim: runtime-class-manager
  # patches the node's containerd config, and k3s manages its own
  # containerd — the first live install will show whether that just
  # works.
  kubectl label node --all wasmedge=true --overwrite
}
time main
