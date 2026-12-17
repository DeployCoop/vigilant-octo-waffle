# BoltBooks Helm chart (vigilant-octo-waffle)

This is the vigilant-octo-waffle catalog copy of the BoltBooks chart. It is auto-discovered from `charts/boltbooks` in the Applications Catalog and Helm Hub. Defaults differ from the upstream generic chart only where vigilant conventions require it: ingress is enabled with an example nginx/mkcert host, pods carry `app.kubernetes.io/part-of: vigilant-octo-waffle`, and Supabase starts disabled so the catalog chart lints/installs in local-only mode before an operator wires signup.

Runs the stateless BoltBooks Next.js web app on any Kubernetes cluster.
Books live in Supabase Postgres in hosted mode, or in each user's browser
local storage in local-only mode. The pod needs no persistent volume.

## Prerequisites

- Kubernetes 1.25+
- Helm 3
- A BoltBooks container image built from the repo `Dockerfile` and pushed
  to a registry your cluster can pull from
- For signup/hosted mode: a Supabase project (Cloud or self-hosted) with
  the BoltBooks migration applied — see `docs/SUPABASE.md` in the BoltBooks repo

Build and push an image, for example:

```bash
docker build -t ghcr.io/boltbooks/boltbooks:0.3.3 .
docker push ghcr.io/boltbooks/boltbooks:0.3.3
```

If you publish under a different registry/repository, set
`image.repository` and `image.tag` accordingly.

## Install with Supabase signup

The Supabase URL must be reachable from users' browsers. Use the
publishable key, or the legacy anon key on older/self-hosted Supabase.
**Never** use a service-role or secret key.

```bash
helm upgrade --install boltbooks ./charts/boltbooks \
  --namespace boltbooks --create-namespace \
  --set supabase.enabled=true \
  --set image.repository=ghcr.io/boltbooks/boltbooks \
  --set image.tag=0.3.3 \
  --set supabase.url=https://your-project.supabase.co \
  --set supabase.publishableKey=sb_publishable_replace_me \
  --set ingress.enabled=true \
  --set ingress.className=nginx \
  --set ingress.host=books.example.com \
  --set ingress.tls.enabled=true
```

Before opening signup, apply `supabase/migrations/` to the Supabase
database and allow these Auth redirect URLs in Supabase:

- `https://books.example.com/auth/callback`
- `https://books.example.com/auth/reset-password`

### Existing Secret (preferred)

```bash
kubectl -n boltbooks create secret generic boltbooks-supabase \
  --from-literal=SUPABASE_URL=https://your-project.supabase.co \
  --from-literal=SUPABASE_PUBLISHABLE_KEY=sb_publishable_replace_me

helm upgrade --install boltbooks ./charts/boltbooks \
  --namespace boltbooks \
  --set supabase.enabled=true \
  --set supabase.existingSecret=boltbooks-supabase
```

Key names inside the Secret can be changed with
`supabase.existingSecretUrlKey` and
`supabase.existingSecretPublishableKeyKey`.

## Local-only mode (vigilant catalog default)

```bash
helm upgrade --install boltbooks ./charts/boltbooks
```

This disables signup; books live in each browser's local storage. Do not
use local-only mode for a shared public deployment expecting accounts.

## Values

| Value | Default | Purpose |
| --- | --- | --- |
| `replicaCount` | `1` | Replicas when autoscaling is off |
| `image.repository` | `ghcr.io/boltbooks/boltbooks` | Container image repository |
| `image.tag` | chart `appVersion` | Container image tag |
| `image.pullPolicy` | `IfNotPresent` | Image pull policy |
| `supabase.enabled` | `false` in vigilant copy | Enable Supabase hosted mode; when true, rendering fails until URL/key or existing Secret is set |
| `supabase.requireAuth` | `true` | Require signup/sign-in |
| `supabase.url` | `""` | Browser-reachable Supabase API URL |
| `supabase.publishableKey` | `""` | Publishable or legacy anon key only |
| `supabase.existingSecret` | `""` | Existing Secret containing URL/key |
| `service.type` / `service.port` | `ClusterIP` / `3000` | Service exposure |
| `ingress.enabled` | `true` in vigilant copy | Create an Ingress; example host/issuer must be changed |
| `ingress.host` | `boltbooks.example.com` | Ingress host; change before use |
| `autoscaling.enabled` | `false` | HorizontalPodAutoscaler |
| `podDisruptionBudget.enabled` | `false` | PodDisruptionBudget; use with 2+ replicas |
| `networkPolicy.enabled` | `false` | NetworkPolicy for ingress, DNS, and HTTP(S) egress |

The chart defaults to non-root, no privilege escalation, dropped Linux
capabilities, `RuntimeDefault` seccomp, a read-only root filesystem with a
writable `/tmp`, and no automounted service-account token. Probes use
`GET /api/health`.

## Validate

```bash
helm lint ./charts/boltbooks -f ./charts/boltbooks/ci/test-values.yaml
helm template boltbooks ./charts/boltbooks -f ./charts/boltbooks/ci/test-values.yaml
helm template boltbooks ./charts/boltbooks --set supabase.enabled=false
```

## Using vigilant's Supabase

BoltBooks needs a **browser-reachable** Supabase URL, so do not use an
internal-only service name such as `supabase-kong`. Point
`supabase.url` at the public Supabase host for your vigilant deployment
(for example the `THIS_SUPA_SUPABASE_PUBLIC_URL` host) and use the
publishable/legacy anon key for that Supabase. Verify the anon key is a
valid Supabase JWT anon key for the deployment before opening signup;
BoltBooks must never receive the service-role key.

Apply the BoltBooks migration from the BoltBooks repo
(`supabase/migrations/20261217000000_boltbooks_auth_and_documents.sql`) to
the Supabase Postgres database, then set Supabase Auth site/redirect URLs
to the BoltBooks ingress host with `/auth/callback` and
`/auth/reset-password` paths.
