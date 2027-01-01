# kitchenowl

KitchenOwl grocery list and recipe manager. Vigilant-octo-waffle catalog chart (auto-discovered from
`charts/kitchenowl/` in the Applications Catalog and Helm Hub).

- Image: `tombursch/kitchenowl:v0.9.1` — Docker Hub tombursch/kitchenowl, verified 2026-12-31.
- Port: 8080 (ClusterIP service, nginx/mkcert ingress with example host `kitchenowl.example.com` — change before installing).
- Persistence: 1Gi PVC at `/data` (local-path, ReadWriteOnce, replicaCount guard at 1).
- Service-account token automount: false; seccomp RuntimeDefault; capabilities dropped.



Secrets: never commit real credentials to values. Supply required
passwords/keys via `extraEnv` with `valueFrom.secretKeyRef`.

Install: `helm install kitchenowl ./charts/kitchenowl -n <namespace> --create-namespace`
