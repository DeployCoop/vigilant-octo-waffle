# Paperclip Helm Chart

Local Helm chart for [Paperclip](https://github.com/paperclipai/paperclip), an
open-source orchestration control plane for zero-human AI agent companies.

## Image Pin

- Image: `ghcr.io/paperclipai/paperclip:sha-f5ed6c4`
- Release: `v2026.1221.0` (commit `f5ed6c430eaae358e0312eaaebfc5c9ea036c9d7`)
- Digest: `sha256:44a97d91f39f463c365e251a331a5a0f31e69c098ecebaeda621f3494bb52470`

Upstream publishes `sha-<short>` and `latest` tags on GHCR (not `v*` semver tags).

## Database Modes

1. **Embedded (default)**: When both `postgres.bundled.enabled` and
   `postgres.external.enabled` are `false`, Paperclip uses its built-in
   embedded database inside `/paperclip`.
2. **Bundled PostgreSQL 17**: Set `postgres.bundled.enabled: true` and
   `existingSecret: paperclip-secrets` (containing `POSTGRES_PASSWORD`).
3. **External PostgreSQL**: Set `postgres.external.enabled: true` and
   `existingSecret: paperclip-secrets` (containing `DATABASE_URL`).

## Validation Guards

The chart fails rendering when:
- `replicaCount > 1` with `ReadWriteOnce` persistence
- Both `postgres.bundled.enabled` and `postgres.external.enabled` are `true`
- Either Postgres mode is enabled without `existingSecret`
