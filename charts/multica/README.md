# Multica (vendored upstream chart)

Vendored copy of the official Multica Helm chart (`oci://ghcr.io/multica-ai/charts/multica`),
version **0.19.2** (`appVersion: v0.19.2`, digest `sha256:46be56e6efc24cf8e4c79f1b2c2fb1509e1c4af71717754af3275c380ade7efe`).

`argo/multica/argocd.yaml` pins the same `targetRevision: 0.19.2`.
See [`argo/multica/README.md`](../../argo/multica/README.md) for deployment,
secret management, optional `collab.enabled` (`COLLAB_SECRET`), and
`postgres.external.enabled` guidance.

## Updating

```bash
rm -rf charts/multica
helm pull oci://ghcr.io/multica-ai/charts/multica --version <new-version> --untar -d charts/
```

Then bump `targetRevision` in `argo/multica/argocd.yaml`, review `values.yaml`
for new secret keys or breaking changes, and update `multica-catalog.test.ts`.
