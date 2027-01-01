# nextcloud

Nextcloud file sync and share. Vigilant-octo-waffle catalog chart (auto-discovered from
`charts/nextcloud/` in the Applications Catalog and Helm Hub).

- Image: `nextcloud:35.0.4` — Docker Hub library/nextcloud (apache variant), verified 2026-12-31.
- Port: 80 (ClusterIP service, nginx/mkcert ingress with example host `nextcloud.example.com` — change before installing).
- Persistence: 10Gi PVC at `/var/www/html` (local-path, ReadWriteOnce, replicaCount guard at 1).
- Service-account token automount: false; seccomp RuntimeDefault; capabilities dropped.

Single-container Nextcloud with the bundled SQLite default is for evaluation/small installs; for real use point it at an external database (see upstream docs).

Secrets: never commit real credentials to values. Supply required
passwords/keys via `extraEnv` with `valueFrom.secretKeyRef`.

Install: `helm install nextcloud ./charts/nextcloud -n <namespace> --create-namespace`
