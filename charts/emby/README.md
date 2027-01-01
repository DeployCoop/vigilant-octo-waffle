# emby

Emby media server. Vigilant-octo-waffle catalog chart (auto-discovered from
`charts/emby/` in the Applications Catalog and Helm Hub).

- Image: `emby/embyserver:4.11.0.28` — Docker Hub emby/embyserver, verified 2026-12-31.
- Port: 8096 (ClusterIP service, nginx/mkcert ingress with example host `emby.example.com` — change before installing).
- Persistence: 5Gi PVC at `/config` (local-path, ReadWriteOnce, replicaCount guard at 1).
- Service-account token automount: false; seccomp RuntimeDefault; capabilities dropped.

Mount media libraries via extraVolumes/extraVolumeMounts. If you are switching to Jellyfin you may not need this chart.

Secrets: never commit real credentials to values. Supply required
passwords/keys via `extraEnv` with `valueFrom.secretKeyRef`.

Install: `helm install emby ./charts/emby -n <namespace> --create-namespace`
