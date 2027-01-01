# homarr

Homarr dashboard. Vigilant-octo-waffle catalog chart (auto-discovered from
`charts/homarr/` in the Applications Catalog and Helm Hub).

- Image: `ghcr.io/homarr-labs/homarr:v2.17.1` — GHCR homarr-labs/homarr, verified 2026-12-31.
- Port: 7575 (ClusterIP service, nginx/mkcert ingress with example host `homarr.example.com` — change before installing).
- Persistence: 1Gi PVC at `/app/data` (local-path, ReadWriteOnce, replicaCount guard at 1).
- Service-account token automount: false; seccomp RuntimeDefault; capabilities dropped.

Set SECRET_ENCRYPTION_KEY before first boot (see values.yaml).

Secrets: never commit real credentials to values. Supply required
passwords/keys via `extraEnv` with `valueFrom.secretKeyRef`.

Install: `helm install homarr ./charts/homarr -n <namespace> --create-namespace`
