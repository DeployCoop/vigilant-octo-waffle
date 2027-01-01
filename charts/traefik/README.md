# traefik

Traefik reverse proxy / ingress controller (opt-in; VOW defaults to ingress-nginx). Vigilant-octo-waffle catalog chart (auto-discovered from
`charts/traefik/` in the Applications Catalog and Helm Hub).

- Image: `traefik:v3.8.3` — Docker Hub library/traefik, verified 2026-12-31.
- Port: 8080 (ClusterIP service, ingress disabled by default).
- Persistence: 1Gi PVC at `/data` (local-path, ReadWriteOnce, replicaCount guard at 1).
- Service-account token automount: true; seccomp RuntimeDefault; capabilities dropped.

OPT-IN ONLY: vigilant-octo-waffle defaults to ingress-nginx. This chart is a minimal Traefik deployment (dashboard on 8080, web/websecure entrypoints); it does NOT include the RBAC/IngressClass/CRDs a full Traefik install needs — use the upstream Traefik chart for production ingress.

Secrets: never commit real credentials to values. Supply required
passwords/keys via `extraEnv` with `valueFrom.secretKeyRef`.

Install: `helm install traefik ./charts/traefik -n <namespace> --create-namespace`
