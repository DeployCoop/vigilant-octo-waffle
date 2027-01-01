# prometheus-operator

Prometheus Operator (minimal, opt-in). Vigilant-octo-waffle catalog chart (auto-discovered from
`charts/prometheus-operator/` in the Applications Catalog and Helm Hub).

- Image: `quay.io/prometheus-operator/prometheus-operator:v0.95.1` — Quay prometheus-operator/prometheus-operator, verified 2026-12-31 (plain v0.95.1 tag present; v0.95.2 only as -amd64).
- Port: 8080 (ClusterIP service, ingress disabled by default).
- No persistence by default.
- Service-account token automount: true; seccomp RuntimeDefault; capabilities dropped.

MINIMAL/OPT-IN: operator deployment only, separate monitoring stack. It does NOT include CRDs/RBAC/admission webhook — use the upstream kube-prometheus-stack chart for production.

Secrets: never commit real credentials to values. Supply required
passwords/keys via `extraEnv` with `valueFrom.secretKeyRef`.

Install: `helm install prometheus-operator ./charts/prometheus-operator -n <namespace> --create-namespace`
