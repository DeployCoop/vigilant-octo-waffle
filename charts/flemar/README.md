# flemar

Flemar (unverified stub — see README). Vigilant-octo-waffle catalog chart (auto-discovered from
`charts/flemar/` in the Applications Catalog and Helm Hub).

- Image: `flemar/flemar:latest` — UNVERIFIED: no identifiable upstream image found 2026-12-31; placeholder only.
- Port: 8080 (ClusterIP service, nginx/mkcert ingress with example host `flemar.example.com` — change before installing).
- Persistence: 1Gi PVC at `/config` (local-path, ReadWriteOnce, replicaCount guard at 1).
- Service-account token automount: false; seccomp RuntimeDefault; capabilities dropped.

STUB: 'flemar' was an old (Oct 2022) ix-applications release and no upstream image/source could be identified. Image, port, and mount are placeholders so the catalog entry exists; set image.repository/tag to the real image before installing.

Secrets: never commit real credentials to values. Supply required
passwords/keys via `extraEnv` with `valueFrom.secretKeyRef`.

Install: `helm install flemar ./charts/flemar -n <namespace> --create-namespace`
