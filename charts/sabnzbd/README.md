# sabnzbd

SABnzbd Usenet download client. Vigilant-octo-waffle catalog chart (auto-discovered from
`charts/sabnzbd/` in the Applications Catalog and Helm Hub).

- Image: `linuxserver/sabnzbd:5.2.1` — Docker Hub linuxserver/sabnzbd, verified 2026-12-31.
- Port: 8080 (ClusterIP service, nginx/mkcert ingress with example host `sabnzbd.example.com` — change before installing).
- Persistence: 2Gi PVC at `/config` (local-path, ReadWriteOnce, replicaCount guard at 1).
- Service-account token automount: false; seccomp RuntimeDefault; capabilities dropped.

Pair with your *arr apps; downloads land wherever you mount via extraVolumes (e.g. a shared downloads PVC at /downloads).

Secrets: never commit real credentials to values. Supply required
passwords/keys via `extraEnv` with `valueFrom.secretKeyRef`.

Install: `helm install sabnzbd ./charts/sabnzbd -n <namespace> --create-namespace`
