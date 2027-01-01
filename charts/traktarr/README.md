# traktarr

Traktarr Trakt list automation worker. Vigilant-octo-waffle catalog chart (auto-discovered from
`charts/traktarr/` in the Applications Catalog and Helm Hub).

- Image: `eafxx/traktarr:latest-1ab84df7` — Docker Hub eafxx/traktarr publishes only latest/dev style tags; pinned to the current latest-<sha>, verified 2026-12-31.
- No Service/Ingress (worker/operator).
- Persistence: 1Gi PVC at `/config` (local-path, ReadWriteOnce, replicaCount guard at 1).
- Service-account token automount: false; seccomp RuntimeDefault; capabilities dropped.

Worker with no web UI: no Service or Ingress. Put your traktarr config (config.json with Trakt/Sonarr/Radarr credentials) on the /config volume; never commit real credentials to values.

Secrets: never commit real credentials to values. Supply required
passwords/keys via `extraEnv` with `valueFrom.secretKeyRef`.

Install: `helm install traktarr ./charts/traktarr -n <namespace> --create-namespace`
