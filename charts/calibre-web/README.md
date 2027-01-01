# calibre-web

Calibre-Web ebook reader web UI. Vigilant-octo-waffle catalog chart (auto-discovered from
`charts/calibre-web/` in the Applications Catalog and Helm Hub).

- Image: `linuxserver/calibre-web:0.6.28` — Docker Hub linuxserver/calibre-web, verified 2026-12-31.
- Port: 8083 (ClusterIP service, nginx/mkcert ingress with example host `calibre-web.example.com` — change before installing).
- Persistence: 2Gi PVC at `/config` (local-path, ReadWriteOnce, replicaCount guard at 1).
- Service-account token automount: false; seccomp RuntimeDefault; capabilities dropped.

Mount your Calibre library via extraVolumes/extraVolumeMounts (e.g. at /books) and point Calibre-Web at it on first setup.

Secrets: never commit real credentials to values. Supply required
passwords/keys via `extraEnv` with `valueFrom.secretKeyRef`.

Install: `helm install calibre-web ./charts/calibre-web -n <namespace> --create-namespace`
