# postgresql

PostgreSQL database (opt-in; VOW defaults to blueprint-supabase). Vigilant-octo-waffle catalog chart (auto-discovered from
`charts/postgresql/` in the Applications Catalog and Helm Hub).

- Image: `postgres:18.7` — Docker Hub library/postgres, verified 2026-12-31.
- Port: 5432 (ClusterIP service, ingress disabled by default).
- Persistence: 10Gi PVC at `/var/lib/postgresql/data` (local-path, ReadWriteOnce, replicaCount guard at 1).
- Service-account token automount: false; seccomp RuntimeDefault; capabilities dropped.

OPT-IN ONLY: vigilant-octo-waffle defaults to blueprint-supabase. No ingress: PostgreSQL is not HTTP. Single instance, no HA/backups — use cloudnative-pg for managed clusters.

Secrets: never commit real credentials to values. Supply required
passwords/keys via `extraEnv` with `valueFrom.secretKeyRef`.

Install: `helm install postgresql ./charts/postgresql -n <namespace> --create-namespace`
