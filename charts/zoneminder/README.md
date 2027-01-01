# zoneminder

ZoneMinder video surveillance. Vigilant-octo-waffle catalog chart (auto-discovered from
`charts/zoneminder/` in the Applications Catalog and Helm Hub).

- Image: `zoneminderhq/zoneminder:1.39.65` — Docker Hub zoneminderhq/zoneminder, verified 2026-12-31.
- Port: 80 (ClusterIP service, nginx/mkcert ingress with example host `zoneminder.example.com` — change before installing).
- Persistence: 20Gi PVC at `/var/cache/zoneminder` (local-path, ReadWriteOnce, replicaCount guard at 1).
- Service-account token automount: false; seccomp RuntimeDefault; capabilities dropped.

ZoneMinder is heavy and may need a large /dev/shm and privileged device access for cameras; add those via extraVolumes/securityContext overrides for your hardware. Default securityContext drops ALL capabilities.

Secrets: never commit real credentials to values. Supply required
passwords/keys via `extraEnv` with `valueFrom.secretKeyRef`.

Install: `helm install zoneminder ./charts/zoneminder -n <namespace> --create-namespace`
