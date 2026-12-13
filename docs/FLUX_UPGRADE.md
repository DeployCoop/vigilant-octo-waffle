# Flux version ceiling and upgrade procedure

Last verified 2026-12-13 against the Flux GA posts and flux2
release notes (fluxcd.io/blog, github.com/fluxcd/flux2/releases)
and the fluxcd-community Helm chart index.

## Why Flux is pinned to 2.7.5

The cluster runs Kubernetes 1.32.3. Flux supports only the latest
three Kubernetes minor versions per release line:

| Flux line | Kubernetes supported | Usable on 1.32.3 |
| --- | --- | --- |
| 2.5 | 1.30, 1.31, 1.32 | yes (EOL 2026-02) |
| 2.6 | 1.31, 1.32, 1.33 | yes (EOL 2026-06) |
| 2.7 | 1.32 (>= 1.32.0), 1.33, 1.34 | **yes — ceiling** |
| 2.8 | 1.33, 1.34, 1.35 | no |
| 2.9 | 1.34, 1.35, 1.36 | no |
| 2.10 | 1.35 (>= 1.35.2), 1.36 (>= 1.36.1), 1.37 | no |

End state of the Dec 2026 reconciliation — every install path
lands the same controllers:

| Surface | Pin |
| --- | --- |
| `argo/flux/argocd.yaml` | flux2 chart 2.17.2 (appVersion 2.7.5) |
| `src/default.env` / `src/example.env` | `THIS_FLUX_VERSION=v2.7.5` |
| `src/flux.sh`, `flux/flux/flux.yaml`, orchestrator bringup | consume `THIS_FLUX_VERSION` |
| `Dockerfile` flux CLI | 2.10.2 (deliberately ahead, see below) |

Chart 2.17.2 is the newest flux2 chart on the 2.7 line; chart
2.18.0 already ships Flux 2.8.1 and the latest chart (2.20.0)
ships Flux 2.10.0. Neither is compatible with Kubernetes 1.32.

**Gate for anything newer:** upgrade the cluster minor first —
1.33+ unlocks Flux 2.8, 1.34.1+ unlocks 2.9, 1.35.2+ unlocks
2.10 — then bump the chart and `THIS_FLUX_VERSION` together.

## The CLI is intentionally ahead

The Dockerfile flux CLI (2.10.2) is newer than the controllers.
That is safe for the migration step below: cluster-mode
`flux migrate` rewrites each custom resource to its CRD's own
storage version, independent of the CLI's bundled API versions.

Two things the newer CLI must not do against this cluster:

- `flux install` / `flux bootstrap` would install Flux 2.10
  controllers, which require Kubernetes 1.35.2+.
- `flux migrate -f .` defaults to the CLI's API versions
  (notification `v1`, only served from Flux 2.10). For manifest
  migration in this repo pass the target explicitly:
  `flux migrate -f . --version=2.7`.

## Upgrading the in-cluster controllers (2.4.0 -> 2.7.5)

Flux 2.7 CRDs remove the `v1beta1` APIs (source, kustomize,
image, notification) and helm `v2beta1`; the image-automation,
image-reflector and OCIRepository storage versions move from
`v1beta2` to `v1`. Stored objects must be migrated in etcd
before the new CRDs land, or the CRD update is rejected while a
removed version is still in `status.storedVersions`.

Chart 2.17.2 has no `crds.migration` value — the pre-upgrade
migration hook job only exists from chart 2.19.0 (Flux 2.9),
which is itself incompatible with this cluster. Setting the
value on 2.17.2 would silently do nothing, so it is not set;
migration is a manual operator step around the ArgoCD sync:

1. `flux migrate` against the cluster (cluster-admin kubeconfig;
   idempotent). This rewrites stored versions to the current
   CRDs' storage versions and clears the beta1 versions.
2. Let ArgoCD sync the `flux` Application. The CRDs are chart
   templates applied server-side (ArgoCD orders CRDs before
   custom resources); the chart's pre-install `flux check` job
   runs as an ArgoCD PreSync hook.
3. `flux migrate` again, to move stored versions onto the new
   `v1` storage versions.
4. `flux check` and confirm all controllers are Ready.

Repo manifests need no migration: every Flux `apiVersion` in the
tree is already stable (`source.toolkit.fluxcd.io/v1`,
`kustomize.toolkit.fluxcd.io/v1`, `helm.toolkit.fluxcd.io/v2`).

The same migrate-before / migrate-after pattern applies to each
future minor once the cluster gate above is cleared (2.8 drops
the `v1beta2`/`v2beta2` APIs, 2.9 drops image/notification
`v1beta2`, 2.10 promotes Alert/Provider to `v1` and drops
deprecated fields). From chart 2.19.0 on, `crds.migration.enabled`
can automate step 1 as a Helm pre-upgrade hook (ArgoCD PreSync);
evaluate it then rather than assuming it.
