# heimdall

Heimdall application dashboard. Vigilant-octo-waffle catalog chart (auto-discovered from
`charts/heimdall/` in the Applications Catalog and Helm Hub).

- Image: `linuxserver/heimdall:2.8.10` — Docker Hub linuxserver/heimdall, verified 2026-12-31.
- Port: 80 (ClusterIP service, nginx/mkcert ingress with example host `heimdall.example.com` — change before installing).
- Persistence: 1Gi PVC at `/config` (local-path, ReadWriteOnce, replicaCount guard at 1).
- Service-account token automount: false; seccomp RuntimeDefault; capabilities dropped.



Secrets: never commit real credentials to values. Supply required
passwords/keys via `extraEnv` with `valueFrom.secretKeyRef`.

Install: `helm install heimdall ./charts/heimdall -n <namespace> --create-namespace`
