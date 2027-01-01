# cloudnative-pg

CloudNativePG operator (minimal, opt-in). Vigilant-octo-waffle catalog chart (auto-discovered from
`charts/cloudnative-pg/` in the Applications Catalog and Helm Hub).

- Image: `ghcr.io/cloudnative-pg/cloudnative-pg:1.31.0` — GHCR cloudnative-pg/cloudnative-pg, verified 2026-12-31.
- No Service/Ingress (worker/operator).
- No persistence by default.
- Service-account token automount: true; seccomp RuntimeDefault; capabilities dropped.

MINIMAL/OPT-IN: operator deployment only. It does NOT include the CRDs, RBAC, webhook, or config the real CloudNativePG install needs — use the upstream cloudnative-pg chart/manifests for production. Added so the catalog lists it and the image pin is recorded.

Secrets: never commit real credentials to values. Supply required
passwords/keys via `extraEnv` with `valueFrom.secretKeyRef`.

Install: `helm install cloudnative-pg ./charts/cloudnative-pg -n <namespace> --create-namespace`
