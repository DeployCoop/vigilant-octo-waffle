# flaresolverr

FlareSolverr Cloudflare bypass proxy for Prowlarr. Vigilant-octo-waffle catalog chart (auto-discovered from
`charts/flaresolverr/` in the Applications Catalog and Helm Hub).

- Image: `flaresolverr/flaresolverr:v3.5.2` — Docker Hub flaresolverr/flaresolverr, verified 2026-12-31.
- Port: 8191 (ClusterIP service, ingress disabled by default).
- No persistence by default.
- Service-account token automount: false; seccomp RuntimeDefault; capabilities dropped.

Point Prowlarr's FlareSolverr indexer proxy at http://<release>-flaresolverr:8191. No ingress by default: this is an internal proxy, not a user UI.

Secrets: never commit real credentials to values. Supply required
passwords/keys via `extraEnv` with `valueFrom.secretKeyRef`.

Install: `helm install flaresolverr ./charts/flaresolverr -n <namespace> --create-namespace`
