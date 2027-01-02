# Paperclip

[Paperclip](https://github.com/paperclipai/paperclip) is an open-source
orchestration control plane for zero-human AI agent companies.

## What VOW deploys

VOW ships a local Helm chart at [`charts/paperclip/`](../../charts/paperclip/README.md)
pinned to `ghcr.io/paperclipai/paperclip:sha-f5ed6c4` (`v2026.1221.0`).
`argo/paperclip/argocd.yaml` deploys it with:

- `existingSecret: paperclip-secrets` (created by `init/pre-paperclip/secret.yaml`)
- Bundled PostgreSQL 17 StatefulSet (`postgres.bundled.enabled: true`)
- Non-root execution (`1000:1000`, `RuntimeDefault` seccomp, `allowPrivilegeEscalation: false`)
- TLS Ingress at `https://${THIS_PAPERCLIP_HOST}.${THIS_DOMAIN}`

## Before deploying: secrets

`init/pre-paperclip/secret.yaml` populates `paperclip-secrets` from:

- `THIS_PAPERCLIP_BETTER_AUTH_SECRET`
- `THIS_PAPERCLIP_AGENT_JWT_SECRET`
- `THIS_PAPERCLIP_POSTGRES_PASSWORD`
- Optional: `THIS_PAPERCLIP_OPENAI_API_KEY`, `THIS_PAPERCLIP_ANTHROPIC_API_KEY`

To use an external Postgres database instead of the bundled StatefulSet, set
`postgres.bundled.enabled: false`, `postgres.external.enabled: true`, and add
`DATABASE_URL` to `paperclip-secrets`.

## Teardown

```bash
kubectl -n argocd delete application paperclip-${THIS_NAMESPACE}
kubectl -n ${THIS_NAMESPACE} delete secret paperclip-secrets
```
