# readarr

Readarr books/audiobooks collection manager. Vigilant-octo-waffle catalog chart (auto-discovered from
`charts/readarr/` in the Applications Catalog and Helm Hub).

- Image: `linuxserver/readarr:0.4.19-nightly` — Docker Hub linuxserver/readarr publishes only nightly/develop tags; pinned to the current nightly, verified 2026-12-31.
- Port: 8787 (ClusterIP service, nginx/mkcert ingress with example host `readarr.example.com` — change before installing).
- Persistence: 2Gi PVC at `/config` (local-path, ReadWriteOnce, replicaCount guard at 1).
- Service-account token automount: false; seccomp RuntimeDefault; capabilities dropped.

Upstream Readarr development has slowed; the linuxserver image tracks nightly builds only, so the tag is pinned to a nightly on purpose.

Secrets: never commit real credentials to values. Supply required
passwords/keys via `extraEnv` with `valueFrom.secretKeyRef`.

Install: `helm install readarr ./charts/readarr -n <namespace> --create-namespace`
