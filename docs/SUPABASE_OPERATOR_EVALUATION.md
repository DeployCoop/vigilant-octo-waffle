# Supabase Operator Migration Evaluation

Status: evaluation only (2026-12-11). No code, chart, or blueprint changes
accompany this document. The vendored `charts/supabase` chart (0.8.0, upstream
commit `c78acffdaf6f9cab5f50a4557ddfffac15059a90`) stays as-is.

## Recommendation

**Stay pinned on the vendored chart now; migrate later when the triggers in
§9 fire.** The operator is real, actively developed, and covers the full
stack — but it is under five months old, its API is `v1alpha1` with an
explicit "may change" warning, and adopting it today forces three unrelated
migrations at once (PostgreSQL 15 → 17, Kong → Envoy, operator-generated
secrets replacing the `THIS_SUPA_*` environment contract) on top of a
database whose only VOW consumers (Seerr/Jellystat/Authelia) need a Postgres
endpoint, not the Supabase platform. None of those forced moves is urgent:
the deprecated chart is "critical fixes only", not removed, and VOW vendors
it, so upstream cannot break the current deploy path.

Do not build a prototype blueprint yet. It would not be drop-in (see §7–§8),
and a half-wired blueprint against a `v1alpha1` API would rot. The blueprint
shape is sketched in §7 so the later migration starts from a known design.

## 1. What upstream did

All in one repository, `supabase-community/supabase-kubernetes` (community
project, explicitly not officially supported by Supabase; Apache-2.0;
created 2022-01-05; 847 stars / 290 forks at access time).

- The traditional chart `charts/supabase` was deprecated on 2026-11-04
  (commit `d491e4f`, PR #288, "chore: deprecate supabase chart and align
  versions with upstream"). Its `Chart.yaml` now reads
  `deprecated: true` and "Deprecated Supabase chart. Use supabase-operator
  and supabase-project instead. Critical fixes only." The last chart release
  is `supabase-0.8.0` (2026-09-05) — the version VOW vendored. No chart
  release has been published since deprecation.
- The replacement is a Go (kubebuilder) operator plus two Helm charts in the
  same repo: `supabase-operator` (controller + CRDs) and `supabase-project`
  (templates the CRs for one project). Charts are distributed as OCI
  artifacts from GHCR (`oci://ghcr.io/supabase-community/charts/...`).
- Versioning was realigned in November 2026: operator and both charts share
  one version number that tracks the upstream Supabase self-hosted release
  they target. Current is **0.8.6** (released 2026-11-30), targeting
  self-hosted `v0.8.6`. Releases are cut via Release Please
  (`RELEASES.md` in the repo).

## 2. Maturity

- **Age:** first operator release `supabase-operator-0.1.0` on 2026-07-15;
  `supabase-project-0.1.0` on 2026-07-18. At evaluation time the operator
  is ~5 months old, with releases 0.1.x (July), then 0.8.3–0.8.6
  (2026-11-04 → 2026-11-30) after the version realignment. The jump from
  0.1.3 to 0.8.3 is the upstream-alignment renumbering, not 70 releases of
  hardening.
- **API stability:** CRDs are `core.supabase.io/v1alpha1`. The README states
  verbatim: "The Operator is in an early stage of development and its API
  may change" and the version section adds that targeting a self-hosted
  release "does not imply … a stable Kubernetes API."
- **Bus factor:** one dominant maintainer. Commit counts at access time:
  `luizfelmach` 351, next contributor 16. Recent releases (v0.8.5, v0.8.6)
  are single-author sync PRs. This is the same maintainer who carried the
  chart, which cuts both ways: continuity of expertise, single point of
  failure.
- **Activity:** pushed 2026-12-05; 16 open PRs, 6 open issues at access
  time. Notable open issues: #280 (2026-10-18, operator ignores Pod overlay
  scheduling fields added after a workload is created), #248 (2026-08-12, db
  pod CrashLoopBackOff on block storage, pgsodium config copy skipped due to
  `lost+found`), #198 (chart-era secrets reverting on `helm upgrade`).
- **Adoption signals:** no production-user list, no CNCF/operatorhub
  listing found; adoption evidence is limited to the repo's own stars/forks
  (which mostly predate the operator, since the repo is from 2022). Treat
  adoption as unproven.
- **Testing:** the repo has controller tests and, as of 2026-12-05, an e2e
  test validating the Helm-deployed stack in an isolated Kind cluster
  (PR #300). Encouraging, very recent.

## 3. CRD shape

15 namespaced CRDs under `core.supabase.io/v1alpha1`: `Project`,
`SingleDatabase`, `ExternalDatabase`, `Migration`, and one per component —
`Auth`, `Rest`, `Meta`, `Realtime`, `Supavisor`, `Storage`, `Analytics`,
`Vector`, `Studio`, `Envoy`, `EdgeRuntime`.

The specs are deliberately thin:

- `Project`: `publicUrl` (required), `databaseRef` (required; kind
  `SingleDatabase` or `ExternalDatabase`), `jwtExpSec`, `postgrest`
  (schemas/maxRows/extraSearchPath), `migrations.enable`. Status carries a
  `Ready` condition plus JWT/password sync hashes.
- Component CRs: an immutable `projectRef`, `replicas`, `config` (env-var
  list), `service` template, and a schemaless `pod` overlay
  (`PodTemplateSpec` with `PreserveUnknownFields`) that is merged over the
  operator-generated pod. There are no first-class fields for image,
  resources, or probes — everything goes through the pod overlay.
- `SingleDatabase`: `pod` overlay, `service`, and `storage` (a PVC spec
  overlay). The operator creates a StatefulSet (1 replica), a standalone
  PVC named `<name>-postgres-data`, a Service named `<name>-postgres`, and a
  Secret named `<name>-postgres-auth`.
- `ExternalDatabase`: host/port/dbName/user plus `passwordRef` (Secret key
  reference). The example values file warns the database "must already
  provide the roles, extensions and credentials expected by
  SingleDatabase"; project migrations still run against it.
- `Migration`: ordered, immutable-after-creation SQL steps against a
  referenced database; also used internally for Supabase upgrade migrations.

CRDs ship as templates inside the `supabase-operator` chart (not the Helm
`crds/` directory), with `crd.enable` / `crd.keep` values; `keep` defaults
to true (`helm.sh/resource-policy: keep`), so CRD upgrades ride normal
`helm upgrade` and uninstall does not delete CRDs. The controller runs with
a cluster-scoped `ClusterRole`/`ClusterRoleBinding` (plus namespaced
leader-election Role), 1 replica, leader election, hardened pod/container
security contexts by default, optional cert-manager and Prometheus
ServiceMonitor integration.

## 4. Coverage vs the current 12 services

VOW's blueprint runs db, auth, rest, realtime, storage, functions, studio,
kong, meta, imgproxy, analytics, vector (image pins carried from the ArgoCD
values; analytics and vector explicitly enabled). Mapping to the operator:

| VOW service | Operator equivalent | Notes |
|---|---|---|
| db (Postgres) | `SingleDatabase` | PG 17, see §5 |
| auth (GoTrue) | `Auth` | config via env list; SMTP/OAuth via Secret refs in env |
| rest (PostgREST) | `Rest` | schemas/maxRows on `Project` |
| realtime | `Realtime` | |
| storage | `Storage` | file backend on its own PVC by default; S3 via env config |
| functions (edge-runtime) | `EdgeRuntime` | operator-managed router/import map; functions supplied via pod overlay volumes (chart ships a hello-function ConfigMap example) |
| studio | `Studio` | own 1Gi PVC in project chart defaults |
| kong | `Envoy` | **Kong is gone.** Upstream self-hosted replaced Kong with Envoy as API gateway; the operator follows upstream. No Kong CR exists |
| meta | `Meta` | |
| imgproxy | sidecar in `Storage` pod | not a separate CR; image `ghcr.io/imgproxy/imgproxy:v4.0.25` baked into operator defaults |
| analytics (Logflare) | `Analytics` | **disabled by default** in project chart (since 0.8.6); VOW enables it today |
| vector | `Vector` | **disabled by default**; per-project DaemonSet log collector, requires analytics |
| — (MinIO in vendored chart) | external / example only | no MinIO CR; `examples/minio.yaml` runs MinIO as a native-sidecar init container in the Storage pod (needs k8s 1.29+), `examples/aws-s3.yaml` / `rustfs.yaml` cover S3 backends |
| — (not in VOW stack) | `Supavisor` | connection pooler, enabled by default in project chart; new component VOW does not run today |

Coverage is effectively complete — arguably more complete than the chart,
since it tracks current upstream self-hosted (Envoy, Supavisor, asymmetric
API keys). The cost is that component images are **baked into the operator
binary** (`internal/defaults/images.go`), not chart values. At 0.8.6/main:
postgres `17.6.1.136`, gotrue `v2.199.0`, postgrest `v14.18`, realtime
`v2.177.1`, storage-api `v1.98.7`, postgres-meta `v0.100.1`, studio
`2026.11.30-sha-2135b29`, edge-runtime `v1.79.2`, logflare `1.56.0`, vector
`0.62.0-alpine`, envoy `v1.39.6`, supavisor `2.10.2`. Compare VOW's pins
(auth `v2.143.0`, rest `v12.0.1`, kong `2.8.1`, studio `20240326-5e5586d`,
…). Migrating is also a multi-year component upgrade of every service,
whether VOW wants it or not; per-component pinning would have to go through
the schemaless pod overlay, which is not a documented image-override path
(and per issue #280, overlay changes after creation are not reliably
applied).

## 5. Postgres version and data implications

- VOW pins `supabase/postgres:15.1.0.147` (PG15) in both the blueprint and
  `argo/supabase/argocd.yaml`, deliberately below even the vendored chart's
  PG17 default (`17.6.1.136`). The operator's baked-in image is
  `supabase/postgres:17.6.1.136` (PG17). There is no supported PG15 option;
  the only lever is the pod overlay.
- Therefore migration = a major-version Postgres upgrade (15 → 17) with no
  in-place path: dump/restore (`pg_dumpall`/`pg_restore`) into a fresh
  `SingleDatabase`, or point `ExternalDatabase` at a separately upgraded
  instance. The operator provides no backup/restore or major-upgrade
  tooling (no backup CRD; nothing in README/chart values).
- Init/roles: the operator runs its own initial `Migration` (embedded SQL:
  `supabase.sql`, `realtime.sql`, `pooler.sql`, `logs.sql`, `webhooks.sql`)
  plus pgsodium and password-sync init containers, and sync Jobs that set
  JWT keys and role passwords in the database. That replaces the chart's
  initdb scripts. A restored dump must not fight the operator's migrations
  (roles/schemas/extensions ownership); this needs a rehearsal, not an
  assumption. `ExternalDatabase` does not avoid this — migrations still run
  and the DB must already provide expected roles/extensions.
- PVC: the operator creates its own PVC (`<name>-postgres-data`, chart
  default 20Gi RWO vs VOW's 8Gi on `openebs-hostpath`). There is no
  `existingClaim` adoption path in the CRD; reusing the chart's PVC would
  mean pre-creating a PVC with the operator's expected name and hoping the
  overlay merge accepts it — unverified, and the data directory layout /
  PG major version differ anyway. Plan on logical migration, not volume
  adoption.
- Consumer impact: the *arr stack reaches Postgres at
  `supabase-postgres.supabase.svc.cluster.local:5432`
  (`ARR_SUPABASE_HOST`) and expects the operator to have pre-created the
  `seerr`/`jellystat`/`authelia` databases. A `SingleDatabase` named
  `supabase` in namespace `supabase` yields Service `supabase-postgres` —
  the DNS name can be preserved. The password cannot (see §6).

## 6. Secrets

This is the sharpest contract change. Today VOW provisions one Secret from
`THIS_SUPA_*` environment variables via waffle `keys:` (fail-closed
interpolation) and wires each chart section to it via `secretRef`/
`secretRefKey`. The operator instead **generates** its secrets: JWT secret
(random hex), anon/service keys, asymmetric keys, publishable and
secret keys, database password, and Studio (Envoy basic-auth)
credentials land in operator-created Secrets (`<project>-jwt`, `<name>-postgres-auth`,
`<project>-envoy-auth`), and sync Jobs push them into the database. The
project chart exposes no values to supply existing JWT/DB/dashboard secrets;
the only bring-your-own-secret surface is `externalDatabase.passwordRef`
and env `valueFrom.secretKeyRef` entries in component `config` (SMTP,
OAuth, S3, …).

Consequences: `THIS_SUPA_SECRET`, `THIS_SUPA_ANON_KEY`,
`THIS_SUPA_SERVICEKEY`, `THIS_SUPA_DB_PASSWORD`, dashboard credentials, and
every consumer wired to them (Seerr/Jellystat/Authelia DB password, any
client holding the anon/service keys) must be re-pointed at
operator-generated values after install — a read-back step the waffle runner
has no mechanism for (it provisions secrets in, it does not harvest them
out). Rotating or pinning known credentials across reinstalls is not
supported by the chart surface evaluated.

## 7. Ingress / gateway

Kong disappears; Envoy is the gateway (`svc/<project>-envoy`, port 8000 in
the README quick start). The project chart has first-class ingress values
(`ingress.enable/host/className/annotations/tls`) forwarding `/` to Envoy
with Studio auth preserved, and `project.publicUrl` must match. That is
cleaner than the current chart wiring, but anything depending on Kong
routes/plugins, the Kong admin surface, or the current service names/ports
must be re-checked. VOW's `init/pre-supabase/stripper.yaml` Traefik
middleware (strip `/overview`) is chart-era wiring that would need
re-validation against Envoy routing.

## 8. How a waffle blueprint would look

Better than feared: because `supabase-project` is a Helm chart that
templates CRs, no raw-manifest/CR-apply step is needed, so the current
runner schema (helm step + `keys:` secrets + healthCheck) can express it:

1. Step `supabase-operator`: chart `supabase-operator`, own namespace
   (`supabase-operator`), `wait: true`. Installs CRDs + controller.
2. Step `supabase-project`: chart `supabase-project`, namespace `supabase`,
   `set:` for `fullnameOverride=supabase`, `project.publicUrl`,
   `singleDatabase.storage.storageClassName=openebs-hostpath` (+ size),
   `analytics.enable=true`, `vector.enable=true` if parity is wanted,
   ingress values, auth SMTP env via `keys:`-provisioned Secret refs.
3. Health check: `podReady` only — the runner has no CR-condition check, so
   "Project Ready" cannot be asserted; pod readiness of operator-managed
   workloads is a weaker proxy (sync Jobs/migrations may still be running).

Blockers/gaps in the runner for this shape:

- **Chart version pinning:** the runner never passes `--version` (known
  limitation; cf. app-template floating). An OCI chart reference would pass
  through as the chart path and float to latest — unacceptable for a
  `v1alpha1` operator. The operator and project charts would have to be
  vendored under `charts/` like `charts/supabase` is today, with the same
  manual re-vendor update process. That also means vendoring 15 CRD
  templates and accepting CRD-upgrade responsibility on every bump.
- **Cluster-scoped resources:** CRDs + ClusterRoleBinding from a waffle step
  is a new privilege footprint for a blueprint (today's Supabase step is
  namespace-scoped). Acceptable for a local control plane, but it should be
  an explicit decision, and uninstall/rollback semantics
  (`rollbackOnFailure`, `crd.keep=true`) need thought: rolling back the
  operator release leaves CRDs and CRs behind.
- **Secret harvest:** as §6 — consumers need generated credentials; the
  runner cannot read them back into `THIS_SUPA_*` or into downstream steps.
  Either downstream blueprints learn to reference operator Secrets directly
  (same-namespace constraint applies) or a manual step remains.
- **Ordering:** operator CRDs must be established before the project chart
  applies CRs; sequential stages + `wait` should cover it, but this is
  exactly the kind of thing that needs a live Kind rehearsal.

Effort estimate (migration, when triggered): vendoring both charts +
blueprint + tests/docs ~1 day; live rehearsal on Kind including
dump/restore of a PG15 fixture, secret re-wiring for Seerr/Jellystat/
Authelia, Envoy ingress check ~1–2 days; production cutover is an operator
runbook (downtime window for dump/restore), not code. Call it 2–3 focused
days plus cutover, assuming no `v1alpha1` surprises. Staying pinned costs
~0 now, with the standing risk in §9.

## 9. Risks, and triggers to revisit

Risks of staying pinned:

- The vendored chart gets "critical fixes only" upstream; component pins in
  the blueprint are already old (2024-era studio/auth/rest). Security fixes
  in upstream self-hosted (e.g. the 0.8.4/0.8.5/0.8.6 security releases in
  Nov 2026) will not reach VOW through the chart path. Mitigating factor:
  VOW's actual consumption is Postgres-only for three local apps; the
  exposed Supabase API surface is a local-cluster concern, and image pins
  can still be bumped manually within the vendored chart.
- PG15 itself ages out (upstream self-hosted is on PG17; Supabase cloud
  still ships PG15 minor releases, e.g. 15.19, so this is slow-moving).

Risks of migrating now:

- `v1alpha1` API churn with a single-maintainer project; CRD changes would
  land in VOW's vendored copies and blueprint `set:` paths.
- Forced PG15→17 + Kong→Envoy + generated-secrets + full component upgrade
  in one move, with no operator-provided backup/upgrade tooling and no
  live-cluster verification yet of even the current chart path.
- Loss of per-component image pinning (operator-baked images).

**Migrate-later triggers** — revisit when any of these fire:

1. Operator API reaches `v1beta1` (or the README drops the "early stage /
   API may change" warning), or a 1.0 release is cut.
2. A second regular maintainer appears (bus factor > 1), or the project
   gains visible production adoption.
3. VOW needs something the pinned chart cannot give: a Supabase component
   security fix that matters for the exposed surface, PG17 features, or
   Supavisor/Envoy specifically.
4. The vendored chart breaks against a Kubernetes version VOW must run, or
   upstream removes the chart / ends critical fixes.
5. A natural data-migration window appears (e.g. the *arr stack's Postgres
   is being rebuilt anyway), making the dump/restore cost ~free.
6. The waffle runner gains chart-version pinning (OCI `--version`) and/or
   secret read-back, removing the vendoring and credential-harvest friction.

Until then: keep `charts/supabase` vendored and pinned, keep the
`THIS_SUPA_*` contract, and treat any image-pin bumps inside the vendored
chart as the maintenance path. Re-check this evaluation against upstream
roughly quarterly or on any trigger above.

## Sources

Accessed 2026-12-11. Primary sources preferred; identifiers copied exactly.

- Repo, README (CRD table, quick start, maturity warning, version policy):
  https://github.com/supabase-community/supabase-kubernetes and
  https://raw.githubusercontent.com/supabase-community/supabase-kubernetes/main/README.md
  (main at `14cbe96a17b281a8668cdd255caa3a5f9ff9acb8`, 2026-12-05)
- Releases (operator 0.1.0 2026-07-15; chart `supabase-0.8.0` 2026-09-05;
  0.8.6 2026-11-30):
  https://github.com/supabase-community/supabase-kubernetes/releases
- Deprecation commit `d491e4f` (2026-11-04, PR #288) and deprecated
  `charts/supabase/Chart.yaml` ("Critical fixes only") — repo history and
  file contents at main.
- CRD types (`api/v1alpha1/*_types.go`), baked images
  (`internal/defaults/images.go`), SingleDatabase StatefulSet/PVC/Secret
  naming (`internal/defaults/singledatabase/`), JWT secret generation
  (`internal/defaults/project/jwt_secret.go`), embedded migrations
  (`internal/assets/migrations/`), imgproxy sidecar
  (`internal/defaults/storage/statefulset.go`) — repo contents at main.
- Chart surfaces: `charts/supabase-operator/{Chart.yaml,values.yaml,
  templates/}` and `charts/supabase-project/{Chart.yaml,values.yaml,
  templates/,examples/}` (incl. `examples/external-database.yaml`,
  `examples/minio.yaml`) — repo contents at main, version 0.8.6.
- Release process/version policy: `RELEASES.md` in the repo.
- Open issues #280, #248, #198; contributor counts; stars/forks — GitHub
  API for the repo, 2026-12-11.
- Upstream self-hosted target: https://github.com/supabase/supabase/releases/tag/self-hosted/v0.8.6
  (as linked from the operator README).
- VOW side: `charts/README.md` (vendored commit
  `c78acffdaf6f9cab5f50a4557ddfffac15059a90`), `BLUEPRINT_NEXTJS_SUPABASE`
  in `packages/orchestrator/src/waffle-blueprints.ts` (PG15 pin
  `15.1.0.147`, `THIS_SUPA_*` keys), `ARR_SUPABASE_HOST` in
  `packages/orchestrator/src/waffle/arr-stack.ts`, waffle step schema in
  `packages/orchestrator/src/waffle/schema.ts`, runner chart resolution in
  `packages/orchestrator/src/waffle/runner.ts`.

Unverified: no live install of the operator was performed; overlay
image-override behavior, PVC adoption, dump/restore against operator
migrations, and Envoy routing parity are assessed from source/docs only.
