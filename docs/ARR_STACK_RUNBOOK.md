# *arr Stack Live-Cluster Runbook

Operator runbook for the first live deployment of the *arr stack blueprints
merged in PR #171, plus their Supabase and Authelia dependencies. Companion to
[WAFFLE_META_PACKAGES.md](WAFFLE_META_PACKAGES.md) §4 entries 7–10, which
describe what the blueprints are; this document is the ordered procedure for
running them on a real cluster and proving each piece works.

> **Status: UNVERIFIED end-to-end.** No live cluster deploy of
> `blueprint-supabase`, `blueprint-arr-stack-nfs`,
> `blueprint-arr-stack-openebs-rwx`, or `blueprint-authelia` has happened. Every identifier below (blueprint ids,
> namespaces, release names, ports, env vars, secret names) was copied from
> source in this repo; anything that could only be confirmed on a live
> cluster is marked **UNVERIFIED**. Treat the first run as a verification
> exercise, not a production cutover, and record every deviation you find.

> **Naming:** this file follows the existing `docs/` convention
> (`WAFFLE_META_PACKAGES.md`, `RELEASE_NOTES_1.0.0.md` — uppercase,
> underscore-separated), so no rename was needed.

---

## 0. Stop-gates — read before running anything

Known mismatches/gates will bite on a first live run. Check each one first;
the runbook steps below assume you have.

### 0.1 Supabase: run the standalone blueprint first (resolved in slice F)

The *arr and Authelia blueprints hardcode Supabase Postgres at
`supabase-postgres.supabase.svc.cluster.local:5432`
(`ARR_SUPABASE_HOST` in `packages/orchestrator/src/waffle/arr-stack.ts`;
Authelia's `configMap.storage.postgres.address` in
`packages/orchestrator/src/waffle-blueprints.ts`). The catalog now has a
standalone blueprint that produces exactly that: **`blueprint-supabase`**
— release `supabase` in namespace `supabase`, with
`deployment.db.fullnameOverride: supabase-postgres` so the DB Service is
`supabase-postgres` and its pod is `supabase-postgres-0`. (The older
`blueprint-nextjs-supabase` is a different deployment: namespace
`nextjs-supabase`, Service `supabase-supabase-db`, plus a Next.js app —
it does **not** satisfy the *arr/Authelia contract; do not substitute
it.) Ordering is still the operator's job — there is no cross-blueprint
`dependsOn` or preflight, so running *arr/Authelia before Supabase (or
before §2.3 database creation) fails at app start (`helm --wait`
timeout), not at preflight.

**Gate:** if the cluster already has a Supabase from another path
(ArgoCD app in `argo/supabase/argocd.yaml`, `src/supabase.sh`), check
whether it matches the contract before running anything:

```bash
kubectl get svc,pods -n supabase
kubectl get svc -A | grep -i supabase
```

- If `supabase-postgres` Service and `supabase-postgres-0` pod already
  exist in namespace `supabase` → skip §2.1, proceed to §2.2/§2.3.
- If they do not → run `blueprint-supabase` (§2.1). Do not paper over a
  mismatch with hand-created alias Services without recording that you
  did — **UNVERIFIED** as a workaround, and it will drift.

### 0.2 Authelia domain: set `AUTHELIA_DOMAIN` (resolved in slice F)

`blueprint-authelia` no longer bakes in `example.com`. The session-cookie
domain, portal host (`auth.<domain>`), access-control rules
(`auth.<domain>` bypass, `*.<domain>` two_factor), and the Jellyfin OIDC
redirect URI (`https://media.<domain>/sso/OID/redirect/authelia`) are
`${AUTHELIA_DOMAIN}` in the step's `set:` values, interpolated by the
runner from the operator environment **fail-closed**: unset, empty,
`change_me`, or `example.com` aborts the run naming the variable, before
any Helm call — including in dry-run (a dry-run must not green-light a
placeholder domain). **Gate:** export `AUTHELIA_DOMAIN` as the real
parent domain (all protected apps must share it or the session cookie
is never sent) in the same environment that launches Studio (§4), with
DNS + TLS for `auth.<domain>`. Whether Authelia cookies work at all on
the localhost-only + mkcert setup is still **UNVERIFIED**.

### 0.3 Chart versions are pinned per step

Every *arr step carries an explicit `version:` field that the runner passes
to Helm as `--version` (`app-template` pinned to `5.3.0`, `seerr-chart`
pinned to `3.11.1`). Every `set:` key was validated against those pinned
versions with `helm template`. Supabase and Authelia charts are vendored
(`charts/supabase/`, `charts/authelia/`), so their versions *are* pinned
by content. **Gate:** confirm the deployed versions with
`helm list -n arr-stack` after the first live run.

### 0.4 Default *arr blueprints create no Ingress (opt-in via `options.ingress`)

The default `blueprint-arr-stack-nfs` and `blueprint-arr-stack-openebs-rwx`
blueprints set no `ingress` option, and the Servarr apps run with
`<APP>__AUTH__METHOD=External` +
`<APP>__AUTH__REQUIRED=DisabledForLocalAddresses` (Bazarr auth is left to
first-run UI config). So after the default run the apps are reachable
only via `kubectl port-forward` / ClusterIP until the operator either
passes `ingress: { domain, autheliaAuthRequest: true }` to
`buildArrStackStages(...)` or adds ingresses manually (§7.4). Do not expose
the apps beyond the cluster before Authelia (or equivalent) is in front:
`DisabledForLocalAddresses` means anything that can reach the Service from
a local address skips app auth. When `ingress.autheliaAuthRequest` is
enabled, AuthRequest annotations are attached to the Servarr/download/stats
apps and skipped for Jellyfin (OIDC) and Seerr (built-in auth).

---

## 1. Prerequisites

- A k3s (or equivalent) cluster with `kubectl` and `helm` on the operator
  host, kubeconfig pointing at the target cluster. Confirm context first:
  `kubectl config current-context` and `kubectl get nodes`.
- The VOW Studio reachable at `http://127.0.0.1:3000`, page `/waffle`
  (Blueprints tab), **or** API access to `POST /api/waffle/run` (see §5.1).
  Runs require the `tasks:run` permission; if authz is enabled, have a
  principal token ready (`Authorization: Bearer …` or `x-vow-token: …`).
  Only one pipeline run at a time — a second concurrent run gets HTTP 409.
- Capacity: the shared `/data` PVC requests **500Gi** RWX
  (`ARR_DATA_SIZE`, claim `prowlarr-data`), plus per-app config PVCs on
  `openebs-hostpath` (2Gi each for prowlarr/qbittorrent/sonarr/radarr/
  lidarr/bazarr, 10Gi jellyfin, 5Gi seerr, 1Gi recyclarr, 1Gi jellystat
  backup). The backing store must actually hold 500Gi — see §3.
- `/dev/net/tun` present on nodes that may schedule qBittorrent (gluetun
  mounts it as a hostPath CharDevice and needs `NET_ADMIN`).
  **UNVERIFIED** on any specific node pool; check with
  `kubectl get nodes` and your node provisioning.
- A WireGuard config (`wg.conf`) from your VPN provider, a Recyclarr
  config (`recyclarr.yml`) with Sonarr/Radarr API keys, and — for
  Authelia — a real parent domain with DNS + TLS for the portal host
  (ingress class `nginx`).
- Decide the variant **before** §3: Axonwall NFS
  (`blueprint-arr-stack-nfs`) or in-cluster OpenEBS RWX
  (`blueprint-arr-stack-openebs-rwx`). Both use the same `nfs-csi`
  StorageClass and the same claim name; they differ only in backing.
  Switching later means re-pointing `nfs-csi` and migrating the tree —
  there is no in-place variant switch.

### Identifier map (copied from source)

| Thing | Value |
|---|---|
| Blueprints | `blueprint-supabase`, `blueprint-arr-stack-nfs`, `blueprint-arr-stack-openebs-rwx`, `blueprint-authelia` (plus `blueprint-nextjs-supabase`, a separate deployment — §0.1) |
| *arr namespace | `arr-stack` (`ARR_NAMESPACE`) |
| Releases in `arr-stack` | `prowlarr`, `qbittorrent`, `sonarr`, `radarr`, `lidarr`, `recyclarr`, `seerr`, `jellyfin`, `bazarr`, `jellystat` |
| Stages (*arr) | `00-storage-foundation`, `20-indexers-download`, `30-managers`, `40-requests-playback`, `50-stats` (11 steps) |
| Shared claim | `prowlarr-data`, 500Gi, RWX, `retain: true`, mounted at `/data` |
| Data StorageClass | `nfs-csi` (both variants) |
| Config StorageClass | `openebs-hostpath` |
| Service ports | prowlarr 9696, qbittorrent 8080, sonarr 8989, radarr 7878, lidarr 8686, bazarr 6767, jellyfin 8096, seerr 80, jellystat 3000, authelia 80 → 9091 |
| Supabase Postgres | `supabase-postgres.supabase.svc.cluster.local:5432`, pod `supabase-postgres-0` in `supabase`, from `blueprint-supabase` (`deployment.db.fullnameOverride: supabase-postgres`) — see §0.1 |
| Authelia | release/namespace `authelia`, Service `authelia.authelia.svc.cluster.local:80` |
| In-cluster NFS server | Deployment/Service `nfs-server` in namespace `nfs-server`, port 2049 |

Service names equal release names for the app-template apps is the
chart's convention as rendered during slice B/C validation, but the exact
Deployment/Service names on a live cluster are **UNVERIFIED** — confirm
with `kubectl get svc,deploy -n arr-stack` after the run and adjust probe
commands if they differ.

---

## 2. Step 1 — Supabase first, then create the app databases

Order is the operator's job: Supabase → databases → *arr → Authelia.
Nothing enforces it.

### 2.1 Run the standalone Supabase blueprint

If your cluster already has the `supabase-postgres` Service in namespace
`supabase` (§0.1 gate), skip to §2.2. Otherwise supply the `THIS_SUPA_*`
secrets per §4, then run **`blueprint-supabase`** from Studio `/waffle`
→ Blueprints → `blueprint-supabase`, or via the API in §5.1 with
`"blueprintId": "blueprint-supabase"`. It is two stages
(`00-storage-foundation` OpenEBS, `10-data-backend` Supabase), release
`supabase` in namespace `supabase`, Secret `supabase-secrets` in
`supabase`. It deploys no Next.js app (that is
`blueprint-nextjs-supabase`, a separate deployment that does not
satisfy the *arr contract — §0.1).

**Success looks like:** run completes; `kubectl get pods -n supabase`
all Ready; Service `supabase-postgres` and pod `supabase-postgres-0`
exist (§2.2); Secret `supabase-secrets` exists in `supabase`.
**If it fails:** check the run log for `[KEYS]` errors first (missing
`THIS_SUPA_*` vars abort naming the variable), then pod events for PVCs
pending on `openebs-hostpath`.

### 2.2 Confirm the Postgres Service the blueprints will use

```bash
kubectl get svc supabase-postgres -n supabase
kubectl get pod supabase-postgres-0 -n supabase
kubectl exec -n supabase supabase-postgres-0 -- pg_isready -U postgres
```

**Success:** Service exists with port 5432, pod Ready, `pg_isready`
reports accepting connections. **If not:** stop and fix §2.1 first. Do not proceed to
the *arr run hoping it resolves; it will fail at Seerr/Jellystat start
after the rest of the stack has already deployed.

### 2.3 Create `seerr`, `jellystat`, and `authelia` databases

Seerr and Jellystat create their own tables but never their database.
Authelia additionally needs its own role. Run once, before the *arr and
Authelia blueprints. The Authelia role password must match
`AUTHELIA_POSTGRES_PASSWORD` (§4) — read it into a shell variable without
echoing it, and do not paste it into shell history:

```bash
read -rsp 'Authelia Postgres role password: ' AUTHELIA_PG_PW; echo
kubectl exec -i -n supabase supabase-postgres-0 -- \
  psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
  -c "CREATE DATABASE seerr;" \
  -c "CREATE DATABASE jellystat;" \
  -c "CREATE DATABASE authelia;" \
  -c "CREATE USER authelia WITH PASSWORD '${AUTHELIA_PG_PW}';" \
  -c "GRANT ALL PRIVILEGES ON DATABASE authelia TO authelia;"
kubectl exec -i -n supabase supabase-postgres-0 -- \
  psql -U postgres -d authelia -v ON_ERROR_STOP=1 \
  -c "GRANT USAGE, CREATE ON SCHEMA public TO authelia;"
unset AUTHELIA_PG_PW
```

Notes:

- `CREATE DATABASE` is not idempotent; on a re-run, "already exists"
  errors for existing databases are expected — verify instead with
  `kubectl exec -n supabase supabase-postgres-0 -- psql -U postgres -d postgres -c '\l'`
  and confirm `seerr`, `jellystat`, `authelia` are listed.
- Seerr/Jellystat connect as `THIS_SUPA_DB_USERNAME` /
  `THIS_SUPA_DB_PASSWORD` (§4). That user must be able to create tables
  in `seerr` and `jellystat`; if your Supabase DB user is not the owner,
  grant accordingly — the exact grant set is **UNVERIFIED** against a
  live Supabase Postgres.
- **Rollback:** `DROP DATABASE seerr;` etc. only before first app start;
  after apps have written tables, dropping is data loss. There is no
  blueprint-level uninstall for these databases.


---

## 3. Step 2 — Storage for the shared `/data` tree (pick ONE variant)

Both variants put `/data` on StorageClass `nfs-csi` — the repo's only
NFS/RWX class, defined in `argo/csi-driver-nfs/argocd.yaml`
(provisioner `nfs.csi.k8s.io`, `reclaimPolicy: Delete`,
`volumeBindingMode: Immediate`, mount option `nfsvers=4.1`, annotated as
the **default** StorageClass). The *arr blueprint does **not** install
the CSI driver or the class; stage `00-storage-foundation` only
installs/verifies OpenEBS and the Prowlarr step asserts `nfs-csi` exists
via a `storageClass` healthCheck. If the class is absent, the run fails
there; if the class exists but its server is unreachable, the
`prowlarr-data` PVC stays Pending and the run fails at `helm --wait`.

Prerequisite for both variants — the CSI driver + class must exist:

```bash
kubectl get sc nfs-csi openebs-hostpath
kubectl get csidriver nfs.csi.k8s.io
kubectl get sc nfs-csi -o jsonpath='{.parameters.server}{" "}{.parameters.share}{"\n"}'
```

If `nfs-csi` is missing, deploy it via the repo path
`src/csi-driver-nfs.sh` (ArgoCD app `csi-driver-nfs-${THIS_NAMESPACE}`
from `argo/csi-driver-nfs/argocd.yaml`). Note the orchestrator's
`deployCsiDriverNfs` helm path installs the driver into `kube-system`
without the Argo values, so it does not by itself create the `nfs-csi`
class as defined here — **UNVERIFIED**; prefer the Argo path.
Also confirm `openebs-hostpath` exists: the blueprints hardcode it, while
`src/default.env` derives `THIS_HOSTPATH_STORAGECLASS` as
`${THIS_NAMESPACE}-hostpath`, which may be a different name on your
cluster. If only the latter exists, config PVCs will pend — that is a
code/config mismatch to resolve before running, not during.

### 3A. Axonwall NFS variant — re-point `nfs-csi` at the Axonwall export

As shipped, `argo/csi-driver-nfs/argocd.yaml` points `nfs-csi` at the
in-cluster server (`server: nfs-server.nfs-server.svc.cluster.local`,
`share: /`). That is **not** Axonwall. Before running
`blueprint-arr-stack-nfs`:

1. On Axonwall, export a share sized for the media tree (≥500Gi usable)
   to the cluster nodes, NFSv4.1-capable, with permissions that let the
   *arr containers write and create hardlinks. Export options and UID/GID
   mapping are operator-supplied and **UNVERIFIED** from this repo —
   record what you used; the hardlink probe (§7.1) is the test.
2. Edit the `storageClass.parameters` in
   `argo/csi-driver-nfs/argocd.yaml`: set `server:` to the Axonwall
   hostname/IP and `share:` to the export path. Keep
   `mountPermissions: "0"` unless you have a reason to change it.
3. Apply it. StorageClass `parameters` are immutable, so ArgoCD sync
   alone cannot change them on an existing class: delete the class and
   let Argo recreate it (or apply the manifest below directly). Deleting
   a StorageClass does not delete existing PVCs/PVs, but **existing PVs
   keep pointing at the old server** — only newly provisioned volumes
   (including a fresh `prowlarr-data`) land on Axonwall. Do this before
   the first *arr run, not after.

```bash
# After editing argo/csi-driver-nfs/argocd.yaml and pushing/syncing per
# your ArgoCD workflow:
kubectl delete sc nfs-csi
# then trigger ArgoCD sync of the csi-driver-nfs app, or apply directly:
AXONWALL_NFS_SERVER='REPLACE_ME'   # Axonwall hostname or IP
AXONWALL_NFS_SHARE='/REPLACE_ME'   # exported path on Axonwall
kubectl apply -f - <<EOF
apiVersion: storage.k8s.io/v1
kind: StorageClass
metadata:
  name: nfs-csi
  annotations:
    storageclass.kubernetes.io/is-default-class: "true"
provisioner: nfs.csi.k8s.io
parameters:
  server: ${AXONWALL_NFS_SERVER}
  share: ${AXONWALL_NFS_SHARE}
  mountPermissions: "0"
reclaimPolicy: Delete
volumeBindingMode: Immediate
mountOptions:
  - nfsvers=4.1
EOF
kubectl get sc nfs-csi -o jsonpath='{.parameters.server}{" "}{.parameters.share}{"\n"}'
```

**Success:** the jsonpath output shows the Axonwall server/share.
**If it fails / warnings:** because `nfs-csi` is annotated default,
re-pointing it also changes where every future default-class PVC in the
cluster lands — check nothing else depends on the in-cluster backing
before deleting the class. If ArgoCD `selfHeal` reverts your direct
`kubectl apply`, the Argo values edit (step 2) is the durable change;
the direct apply is only a bootstrap.

### 3B. OpenEBS RWX variant — provision the in-cluster NFS server

Here `nfs-csi` keeps its shipped parameters
(`server: nfs-server.nfs-server.svc.cluster.local`, `share: /`) and the
backing is the in-cluster NFS server from `init/openebs-nfs`
(Deployment `nfs-server` in namespace `nfs-server`, image
`itsthenetwork/nfs-server-alpine`, privileged, Service `nfs-server:2049`,
backing PVC `${THIS_NAME}-nfs-server-claim` on
`${THIS_NFS_STORAGECLASS}`, default `${THIS_HOSTPATH_STORAGECLASS}`).
The waffle schema has no manifest-apply step and the runner never calls
`deployOpenEBS`/`installNfs`, so **the blueprint cannot provision this
server** — the operator must, before running
`blueprint-arr-stack-openebs-rwx`:

1. Set the size **before first provisioning**. The backing PVC defaults
   to `THIS_OPENEBS_NFS_DISK_SIZE=2Gi` (`src/default.env`), far below
   the 500Gi `/data` PVC; the NFS CSI provisioner creates subdirectories
   and does not enforce real share capacity at bind time, so an
   undersized backing PVC binds fine and fills up later under the media
   tree. PVC size is effectively one-way — fixing it after the fact
   means recreating the claim and the tree on it.
2. Provision through the OpenEBS path, which applies `init/openebs-nfs`
   when `THIS_OPENEBS_INSTALL_NFS=true`:

```bash
export THIS_OPENEBS_INSTALL_NFS=true
export THIS_OPENEBS_NFS_DISK_SIZE=500Gi   # >= shared /data size; more if the tree will grow
./src/k3s_storage.sh install --engine openebs
# (src/openebs.sh honors the same variables; storage.ts deployOpenEBS
#  with installNfs does too, but no CLI/API route exposes it today.)
```

3. Verify before running the blueprint:

```bash
kubectl get deploy,svc,pvc -n nfs-server
kubectl get sc nfs-csi -o jsonpath='{.parameters.server}{" "}{.parameters.share}{"\n"}'
```

**Success:** `nfs-server` Deployment Available, Service port 2049,
backing PVC Bound at ≥500Gi, `nfs-csi` parameters show
`nfs-server.nfs-server.svc.cluster.local` and `/`.
**If it fails:** PVC Pending usually means `${THIS_NFS_STORAGECLASS}`
(default `${THIS_NAMESPACE}-hostpath`) does not exist or has no capacity
on the node; the NFS server is a single point of failure by design — if
its pod or node dies, every media app loses `/data` at once (unlike the
Axonwall variant). Also confirm the node hosting the backing PVC has
≥500Gi free; hostpath LocalPV does not thin-provision your way out.

---

## 4. Step 3 — Supply secrets (before starting Studio)

All secrets flow through pipeline/step `keys:` literals of the form
`${VAR}`. The runner resolves them from the **Studio server process
environment first**, then `<projectRoot>/.env.production`, then
`<projectRoot>/.env` (`loadProjectEnvFiles` in
`packages/orchestrator/src/waffle/secrets.ts`). Consequences:

- **Exporting variables in the shell you `curl` from does nothing.** The
  API request carries no env. Variables must be in the environment of
  the process running Studio (host `pnpm start` / `pnpm dev` from a
  shell where you exported them), or in the project `.env` files.
- **Docker Compose trap:** `docker-compose.yaml` mounts only `./.env`
  (not `.env.production`) and sets only `NODE_ENV=production` in
  `environment:`. Host exports do not reach the container. Multi-line
  secrets (below) therefore cannot reach a Compose-run Studio at all
  without modifying the Compose file — run Studio on the host for the
  first deployment, or treat the Compose change as its own reviewed
  change. **UNVERIFIED** either way on a live host.
- **`.env` truncation trap:** the loader splits the file on newlines and
  takes `KEY=VALUE` per line. A multi-line value pasted into `.env`
  (a `wg.conf`, `recyclarr.yml`, a PEM, a users YAML) is silently
  truncated to its first line. Multi-line values **must** come from the
  process environment.
- **Fail-closed, with two caveats:** an unset/empty variable or a value
  containing `change_me` aborts the run naming the variable, before the
  Helm call for that step. But (a) a **dry-run does not validate
  secrets** — `provisionSecrets` simulates and returns before the
  missing-variable check, so a green dry-run proves nothing about
  secrets (exception: `${AUTHELIA_DOMAIN}` set-value interpolation
  *does* run in dry-run and fails closed); and (b) if `kubectl apply` of the Secret itself fails, the
  runner logs `[KEYS] Notice: Secret sync encountered: …` and continues
  — always confirm the `[KEYS] Secret "…" synchronized` line in the run
  log for each secret.

### Variables required

Standalone Supabase blueprint (`blueprint-supabase`, into Secret
`supabase-secrets` in `supabase`; the same list applies to
`blueprint-nextjs-supabase` in `nextjs-supabase` — shared step helper):
`THIS_SUPA_SECRET`, `THIS_SUPA_ANON_KEY`, `THIS_SUPA_SERVICEKEY`,
`THIS_SUPA_DB_PASSWORD`, `THIS_SUPA_DB_DATABASE`,
`THIS_SUPA_SMTP_USERNAME`, `THIS_SUPA_SMTP_PASSWORD`,
`THIS_SUPA_DASHBOARD_USERNAME`, `THIS_SUPA_DASHBOARD_PASSWORD`,
`THIS_SUPA_ANALYTICS_PUBLIC_TOKEN`, `THIS_SUPA_ANALYTICS_PRIVATE_TOKEN`,
`THIS_SUPA_S3_KEY_ID`, `THIS_SUPA_S3_ACCESS_KEY`,
`THIS_SUPA_REALTIME_SECRET_KEY_BASE`, `THIS_SUPA_REALTIME_DB_ENC_KEY`,
`THIS_SUPA_META_CRYPTO_KEY`, `THIS_SUPA_MINIO_USER`,
`THIS_SUPA_MINIO_PASSWORD`, `THIS_SUPA_DASHBOARD_OPENAI_API_KEY`
(the last is only Studio's `OPENAI_API_KEY` env — supply a real key
only if using Studio AI features; any non-empty operator value keeps
the pod starting without the chart demo key). No chart demo secret
renders: every secret section points at `supabase-secrets`.
(Note: `src/default.env` auto-generates several `THIS_SUPA_*` values for
the shell/Argo paths, but the waffle runner does **not** read
`src/default.env` — unset here means abort, not auto-generate.)

*arr blueprints (either variant):
`THIS_SUPA_DB_USERNAME` and `THIS_SUPA_DB_PASSWORD` (Seerr Secret
`seerr-secrets` keys `DB_USER`/`DB_PASS`; Jellystat Secret
`jellystat-secrets` keys `POSTGRES_USER`/`POSTGRES_PASSWORD` — must match
the real Supabase DB credentials from §2), `JELLYSTAT_JWT_SECRET`
(`jellystat-secrets` key `JWT_SECRET`), `WG_CONF` (full `wg.conf`
contents → `qbittorrent-secrets` key `wg.conf`, mounted as
`/gluetun/wireguard/wg0.conf`), `RECYCLARR_YML` (full `recyclarr.yml`
contents → `recyclarr-secrets`, mounted at `/config/recyclarr.yml`).
`WG_CONF` and `RECYCLARR_YML` are multi-line: process env only.

Authelia (`blueprint-authelia`, Secrets `authelia-secrets` +
`authelia-users` in namespace `authelia`):
`AUTHELIA_DOMAIN` (real parent domain for the cookie/portal/access
rules/OIDC redirect — non-secret, interpolated fail-closed including
in dry-run; `example.com` is rejected, §0.2),
`AUTHELIA_POSTGRES_PASSWORD` (must match §2.3),
`AUTHELIA_SESSION_ENCRYPTION_KEY`, `AUTHELIA_STORAGE_ENCRYPTION_KEY`,
`AUTHELIA_OIDC_HMAC_SECRET`, `AUTHELIA_RESET_PASSWORD_JWT_SECRET`
(each e.g. `openssl rand -hex 64`),
`AUTHELIA_OIDC_JWKS_PRIVATE_KEY_PEM` (full PEM, RSA ≥2048,
e.g. `openssl genrsa 4096` — multi-line, process env only),
`AUTHELIA_OIDC_CLIENT_JELLYFIN_SECRET` (as it must appear in Authelia
config: `$plaintext$…` or a `$pbkdf2-sha512$…` digest),
`AUTHELIA_USERS_FILE` (full `users_database.yml`, argon2id hashes,
first user in group `admins` — multi-line, process env only).

### Supplying them

Single-line values may go in the project `.env` (mode 600, never
committed) or the process env. Multi-line values from files kept outside
the repo, mode 600:

```bash
# In the SAME shell that will launch Studio on the host:
export WG_CONF="$(cat /path/outside/repo/wg.conf)"
export RECYCLARR_YML="$(cat /path/outside/repo/recyclarr.yml)"
export AUTHELIA_OIDC_JWKS_PRIVATE_KEY_PEM="$(cat /path/outside/repo/authelia-jwks.pem)"
export AUTHELIA_USERS_FILE="$(cat /path/outside/repo/users_database.yml)"
# Single-line secrets: prompt, do not type values into history:
read -rsp 'THIS_SUPA_DB_PASSWORD: ' THIS_SUPA_DB_PASSWORD; echo
export THIS_SUPA_DB_PASSWORD
# …repeat for the other single-line variables, then launch Studio:
pnpm start
```

Sanity-check presence (never values) before running:
`for v in WG_CONF RECYCLARR_YML THIS_SUPA_DB_USERNAME THIS_SUPA_DB_PASSWORD JELLYSTAT_JWT_SECRET; do [ -n "${!v:-}" ] && echo "$v set" || echo "$v MISSING"; done`
— in the Studio shell. After the run, the Secrets exist in-cluster
(`kubectl get secrets -n arr-stack`); rotating a value means re-running
the blueprint (or updating the Secret and restarting the app) — there is
no separate rotation path in the runner.


---

## 5. Step 4 — Run the blueprints, in order

### 5.1 How to start a run

**Studio:** open `http://127.0.0.1:3000/waffle`, Blueprints tab, select
the blueprint, run (dry-run first if you want manifest validation — but
remember §4: dry-run does not validate secrets and deploys nothing).
Watch the streaming log; the run is asynchronous.

**API equivalent:**

```bash
# Dry-run, then live run. Add auth header if authz is enabled:
#   -H "Authorization: Bearer ${VOW_TOKEN}"
curl -sS -X POST http://127.0.0.1:3000/api/waffle/run \
  -H 'Content-Type: application/json' \
  -d '{"blueprintId": "blueprint-arr-stack-nfs", "dryRun": true}'
curl -sS -X POST http://127.0.0.1:3000/api/waffle/run \
  -H 'Content-Type: application/json' \
  -d '{"blueprintId": "blueprint-arr-stack-nfs", "dryRun": false}'
```

`blueprintId` accepts the full `metadata.name` (or the name without the
`blueprint-` prefix). Unknown id → 404; another run in progress → 409;
validation failure → 400. A 200 response only means the run *started* —
poll `GET /api/waffle` (`activeRun` / `history`) or watch Studio until
the run reaches `completed`/`failed`. Abort via Studio or
`POST /api/waffle/abort`; aborting halts between steps and does **not**
uninstall already-deployed releases (see §8).

### 5.2 Order

1. Supabase (§2) and databases (§2.3) — done.
2. Storage variant preparation (§3A or §3B) — done.
3. Secrets in Studio's environment (§4) — done.
4. **One** *arr variant: `blueprint-arr-stack-nfs` **or**
   `blueprint-arr-stack-openebs-rwx`. Stages run in array order:
   `00-storage-foundation` (OpenEBS) → `20-indexers-download`
   (prowlarr, then qbittorrent/gluetun, **series** so the namespace and
   shared `prowlarr-data` PVC exist before qBittorrent mounts it) →
   `30-managers` (sonarr/radarr/lidarr/recyclarr CronJob running
   `args: ["sync"]`, parallel) → `40-requests-playback`
   (seerr with `fullnameOverride: seerr` / jellyfin / bazarr, parallel) →
   `50-stats` (jellystat). `dependsOn` documents the DAG; execution is
   stage-array order. `rollbackOnFailure: true` halts the pipeline on a
   failed stage — it does not roll back Helm releases.
5. Probes §7.1–§7.3 and §7.5 before exposing anything.
6. Authelia last (§6), with `AUTHELIA_DOMAIN` set (§0.2),
   then probes §7.4.

**Success looks like:** run `completed`, 11/11 steps;
`kubectl get pods,pvc,svc -n arr-stack` shows all pods Ready,
`prowlarr-data` Bound (500Gi, RWX), config PVCs Bound; run log shows a
`[KEYS] Secret "…" synchronized` line for `qbittorrent-secrets`,
`recyclarr-secrets`, `seerr-secrets`, `jellystat-secrets` and no
`[KEYS] Notice` lines.
**If a stage fails:** read the failing step's Helm output in the run
log, then `kubectl describe pod -n arr-stack …` / `kubectl get events -n arr-stack --sort-by=.lastTimestamp`.
Common first-run causes, in order: missing secret var (named in the
error), `nfs-csi` missing or server unreachable (PVC Pending),
`openebs-hostpath` missing (config PVCs Pending), Supabase unreachable
or databases missing (seerr/jellystat CrashLoop — check
`kubectl logs -n arr-stack deploy/seerr`), `/dev/net/tun` unavailable
(qbittorrent pod fails to start). Fix the cause and re-run the same
blueprint; Helm `upgrade --install` makes re-runs converge, and
`prowlarr-data` has `retain: true` so the media tree survives.

---

## 6. Step 5 — Authelia (optional, after *arr)

Prerequisites: `AUTHELIA_DOMAIN` set to the real parent domain (§0.2), `authelia`
database + role created (§2.3), all `AUTHELIA_*` vars in Studio's
environment (§4), ingress-nginx present (blueprint preflight requires
controller `nginx`), DNS/TLS for the portal host. Then run
`blueprint-authelia` the same way as §5.1. It is one stage
(`10-authelia`), one step: release `authelia` in namespace `authelia`,
Deployment replicas 1, no PVC (state in Supabase Postgres), file users
mounted at `/config-users/users_database.yml` (watched), filesystem
notifier writing `/config/notification.txt`, AuthRequest + ForwardAuth
endpoints enabled, Jellyfin OIDC client `jellyfin`.

**Success:** pod Ready; `kubectl get svc,ingress -n authelia` shows
Service `authelia` port 80 and the portal ingress; logs show no Postgres
connection errors. **If it fails:** Postgres auth errors → password
mismatch with §2.3; config errors → check the JWKS PEM and users file
arrived untruncated (§4 trap — a truncated PEM fails to parse);
`kubectl logs -n authelia deploy/authelia` is the source of truth.
First user then signs in at the portal and registers TOTP; flows needing
email write to `/config/notification.txt` in the pod:
`kubectl exec -n authelia deploy/authelia -- cat /config/notification.txt`.
Sessions are in-memory: a pod restart logs everyone out.

---

## 7. Probes

Run these after the relevant blueprint completes, before ingress/exposure.
Each probe states its success criterion and what to do on failure.
Pod/Deployment names assume release-name naming (**UNVERIFIED** live);
if a name does not resolve, list the namespace and substitute.

### 7.1 Hardlink inode probe (per storage backend)

Proves the shared `/data` tree supports hardlinks across apps — the
property the one-tree design exists for (atomic imports without copies).
Run once per backend (Axonwall export and in-cluster NFS server behave
differently; passing on one says nothing about the other).

```bash
#!/usr/bin/env bash
set -u
NS=arr-stack
SONARR_POD="$(kubectl get pods -n "$NS" -o name | grep -E '^pod/sonarr-' | head -n1)"
RADARR_POD="$(kubectl get pods -n "$NS" -o name | grep -E '^pod/radarr-' | head -n1)"
[ -n "$SONARR_POD" ] && [ -n "$RADARR_POD" ] || { echo "FAIL: sonarr/radarr pod not found"; exit 1; }

kubectl exec -n "$NS" "$SONARR_POD" -- sh -c \
  'mkdir -p /data/.arr-probe && echo hardlink-probe > /data/.arr-probe/src && stat -c %i /data/.arr-probe/src'
kubectl exec -n "$NS" "$RADARR_POD" -- sh -c \
  'ln /data/.arr-probe/src /data/.arr-probe/dst && stat -c %i /data/.arr-probe/dst'
```

**Success:** both `stat` outputs print the **same inode number**, and
`ln` exits 0. Clean up afterwards:
`kubectl exec -n arr-stack "$SONARR_POD" -- rm -rf /data/.arr-probe`
(in the same shell, or re-derive the pod name).
**If it fails:**
- `ln: … Invalid cross-device link` / `Operation not permitted` → the
  backend/export does not support hardlinks as mounted. On Axonwall,
  check export options and that both pods mount the same share (not
  subdirectories of different exports); on the in-cluster server, check
  the backing filesystem. Do not proceed to library imports expecting
  atomic moves — imports will copy (slow, double space) or fail.
  Fixing this is a storage change, not an app setting.
- `stat: not found` / shell differences → container tooling
  **UNVERIFIED**; fall back to `ls -i /data/.arr-probe/` in both pods and
  compare inode columns.
- Permission denied → UID/GID or export squash settings; align the
  export with the containers' user before first import.

### 7.2 gluetun leak check

The blueprint configures no gluetun control API (no
`HTTP_CONTROL_SERVER_*` values in `arr-stack.ts`), so there is no
`:8000` endpoint to probe; check from inside the shared network
namespace instead. gluetun sets `FIREWALL_INPUT_PORTS=8080` so cluster
access to qBittorrent's WebUI still works through the tunnel (and
`gluetunOutboundSubnets` may be passed via `ArrStackOptions` when
cross-subnet LAN access is required). qBittorrent and gluetun are
containers `main` and `gluetun` in the same pod, with `advancedMounts`
scoping `/data` to `main` and `/dev/net/tun` to `gluetun` — egress from
either must show the VPN exit IP, never the cluster's.

```bash
#!/usr/bin/env bash
set -u
NS=arr-stack
IP_ECHO_URL='https://api.ipify.org'   # operator-chosen IP echo service
EXPECTED_VPN_IP='REPLACE_ME'          # your VPN exit IP, if known/stable
NON_VPN_IP='REPLACE_ME'               # cluster/host public IP (must NOT appear)

kubectl logs -n "$NS" deploy/qbittorrent -c gluetun --tail=50
POD="$(kubectl get pods -n "$NS" -o name | grep -E '^pod/qbittorrent-' | head -n1)"
[ -n "$POD" ] || { echo "FAIL: qbittorrent pod not found"; exit 1; }
for c in main gluetun; do
  echo "container $c egress:"
  kubectl exec -n "$NS" "$POD" -c "$c" -- sh -c \
    "wget -qO- '$IP_ECHO_URL' 2>/dev/null || curl -fsS '$IP_ECHO_URL'" || echo "  (no wget/curl or no egress)"
done
echo "expected VPN IP: $EXPECTED_VPN_IP ; must-not-see: $NON_VPN_IP"
```

**Success:** gluetun logs show the WireGuard tunnel up (handshake /
public IP lines — exact wording **UNVERIFIED** for gluetun v3.41.3);
both containers report the VPN exit IP and neither reports
`NON_VPN_IP`. **If it fails:**
- Egress shows `NON_VPN_IP` → **leak. Stop qBittorrent immediately**
  (`kubectl scale deploy/qbittorrent -n arr-stack --replicas=0`) and do
  not restart it until `WG_CONF` / gluetun config is fixed and this
  probe passes. There is no silent no-VPN mode in the blueprint, so a
  leak means the tunnel config itself is wrong.
- No egress at all from `main` but tunnel up in logs → likely DNS or
  firewall behavior inside gluetun; check gluetun logs before touching
  qBittorrent settings. No-egress is fail-safe; do not "fix" it by
  removing the gluetun container (that is the manual `vpn:none` escape
  and defeats the design).
- `wget`/`curl` missing in a container → tooling **UNVERIFIED**; use
  the other container's result plus gluetun logs, and record which
  container could not be probed directly.

### 7.3 Seerr first login (port-forward, before ingress)

Seerr has no ingress from the default blueprint; do first-run setup over a
port-forward so the setup wizard is never exposed unauthenticated.
The step sets `fullnameOverride: seerr` and `serviceAccount.automount: false`,
so the Service name is `seerr` port 80 in `arr-stack`:

```bash
kubectl port-forward -n arr-stack svc/seerr 18080:80
# then open http://127.0.0.1:18080 in a browser
```

**Success:** Seerr setup wizard loads; completing it (admin account,
Jellyfin connection — Jellyfin Service `jellyfin` port 8096 in
`arr-stack`) persists across a pod restart, proving the `seerr`
database in Supabase Postgres is being used. Confirm tables exist:
`kubectl exec -n supabase supabase-postgres-0 -- psql -U postgres -d seerr -c '\dt'`.
**If it fails:** wizard never loads → `kubectl logs -n arr-stack deploy/seerr`
for Postgres connection errors (wrong `THIS_SUPA_DB_*`, missing `seerr`
database, or Supabase not yet deployed per §2.1); setup resets after restart →
Seerr is not reaching Postgres and fell back or failed to persist —
do not expose it until persistence is proven. Jellyfin connection
refused from Seerr → use the in-cluster Service DNS
(`jellyfin.arr-stack.svc.cluster.local:8096`), not a host IP
(**UNVERIFIED** which form the wizard accepts best; record what worked).
Same port-forward pattern reaches the other apps for first-run config:
prowlarr 9696, sonarr 8989, radarr 7878, lidarr 8686, bazarr 6767,
jellyfin 8096, jellystat 3000, qbittorrent 8080 — e.g.
`kubectl port-forward -n arr-stack svc/sonarr 18989:8989`. Bazarr auth
must be set in its UI on first run (§0.4); the Servarr apps rely on
external auth, so keep them port-forward-only until §7.4 passes.

### 7.4 Authelia login, AuthRequest, and OIDC

Requires `AUTHELIA_DOMAIN` set to the real domain (§0.2). Three checks, in
order; stop at the first failure.

1. **Portal login.** Open `https://auth.<AUTHELIA_DOMAIN>`, sign in as
   the first `admins` user, register
   TOTP. **Success:** login completes and the session cookie persists
   across page loads. **Failure:** cookie not persisted / redirect loop
   → cookie domain vs. actual host mismatch (§0.2), or the
   localhost+mkcert cookie question (UNVERIFIED) — check browser cookie
   storage for the domain the cookie was set on before changing config.
2. **AuthRequest on a protected app.** This requires an Ingress for an
   *arr app, which the blueprints do not create (§0.4). Once the
   operator adds one (host under the same parent domain), annotate it —
   never the Authelia ingress itself:

   ```yaml
   nginx.ingress.kubernetes.io/auth-method: 'GET'
   nginx.ingress.kubernetes.io/auth-url: 'http://authelia.authelia.svc.cluster.local/api/authz/auth-request'
   nginx.ingress.kubernetes.io/auth-signin: 'https://auth.<AUTHELIA_DOMAIN>?rm=$request_method'
   nginx.ingress.kubernetes.io/auth-response-headers: 'Remote-User,Remote-Name,Remote-Groups,Remote-Email'
   ```

   (Substitute the real portal host for `<AUTHELIA_DOMAIN>`. AuthRequest
   is the ingress-nginx mechanism; ForwardAuth is for Traefik/Caddy and
   is also enabled in the blueprint but is not what nginx uses.)
   Quick endpoint sanity check from inside the cluster first:

   ```bash
   kubectl run -n arr-stack authz-probe --rm -i --restart=Never \
     --image=busybox:1.36 -- wget -S -O /dev/null \
     http://authelia.authelia.svc.cluster.local/api/authz/auth-request 2>&1 | head -n 20
   ```

   **Success:** unauthenticated request to the protected host redirects
   to the portal; after two-factor login the app loads and sees
   `Remote-User` etc. The bare endpoint probe returning 401/403 without
   a session cookie is expected — connection refused / 404 is not.
   **Failure:** 500 from nginx → auth-url unreachable or Authelia down
   (`kubectl logs -n authelia deploy/authelia`, check ingress-nginx
   controller logs); redirect loop → cookie domain (§0.2) or the
   annotations landed on the Authelia ingress itself; app loads without
   login → annotations not applied or access-control rule bypassing
   (blueprint rules: bypass portal host, two_factor `*.<domain>`,
   default deny). API/machine clients that cannot do browser login need
   an explicit operator exemption rule — out of scope of the blueprint.
   The `busybox:1.36` probe image is operator-supplied; substitute a
   locally available image in air-gapped clusters (**UNVERIFIED**
   availability).
3. **Jellyfin OIDC.** Requires the Jellyfin SSO plugin with provider
   named exactly `authelia`, issuer = portal URL, client_id `jellyfin`,
   secret matching `AUTHELIA_OIDC_CLIENT_JELLYFIN_SECRET`, redirect URI
   `https://media.<AUTHELIA_DOMAIN>/sso/OID/redirect/authelia`, scopes
   `openid profile email groups`. **Success:** Jellyfin login redirects
   to Authelia, two-factor completes, returns to Jellyfin signed in.
   **Failure:** redirect_uri mismatch → Jellyfin's media host is not
   `media.<AUTHELIA_DOMAIN>` (§0.2); invalid client secret →
   the `$plaintext$`/`$pbkdf2-sha512$` form in
   `AUTHELIA_OIDC_CLIENT_JELLYFIN_SECRET` vs. what Jellyfin sends.
   Note upstream `9p4/jellyfin-plugin-sso` was archived 2026-05-12; the
   OIDC client works with the plugin or its forks — plugin install
   itself is **UNVERIFIED** and not part of any blueprint.

### 7.5 Recyclarr first sync

Recyclarr is a CronJob (`0 3 * * *` UTC) running `args: ["sync"]` (without
that explicit arg, the container entrypoint starts an infinite `supercronic`
daemon instead of exiting) with no healthCheck; do not
wait for 03:00 to learn the config is wrong. Trigger one job manually
from the CronJob and watch it:

```bash
kubectl get cronjob,job -n arr-stack
kubectl create job -n arr-stack --from=cronjob/recyclarr recyclarr-first-sync
kubectl wait -n arr-stack --for=condition=complete job/recyclarr-first-sync --timeout=10m
kubectl logs -n arr-stack job/recyclarr-first-sync
```

**Success:** job completes; logs show Sonarr/Radarr connections and a
sync summary without auth errors. **If it fails:** connection refused →
`recyclarr.yml` base URLs must be in-cluster Service DNS
(`http://sonarr.arr-stack.svc.cluster.local:8989`,
`http://radarr.arr-stack.svc.cluster.local:7878` — form **UNVERIFIED**
against a live Recyclarr 7.4.0; record what worked); 401 → API keys in
`RECYCLARR_YML` do not match the apps' keys (set app API keys first via
§7.3 port-forwards, then update the secret and re-run the blueprint or
the job). Delete the manual job afterwards
(`kubectl delete job -n arr-stack recyclarr-first-sync`); the CronJob
remains for the daily run. A failed manual job does not block the rest
of the stack, but do not call the deployment done until one sync passes.


---

## 8. Rollback and abort notes

- **Abort a run:** Studio abort button or `POST /api/waffle/abort`.
  Halts between steps; already-installed Helm releases stay installed.
  There is no automatic rollback despite `rollbackOnFailure: true`
  (that flag halts the pipeline on failure).
- **Remove the *arr stack:** uninstall releases in reverse dependency
  order and delete the namespace only when you mean it:

  ```bash
  helm uninstall -n arr-stack jellystat seerr jellyfin bazarr \
    recyclarr sonarr radarr lidarr qbittorrent prowlarr
  kubectl get pvc -n arr-stack   # prowlarr-data has retain: true
  ```

  `prowlarr-data` is retained on Prowlarr uninstall by design — the
  media tree survives. Deleting the PVC deletes the tree (on
  `nfs-csi`, `reclaimPolicy: Delete` removes the subdirectory on the
  server; on Axonwall that is your export's data). Config PVCs are
  deleted with their releases; app config/API keys go with them.
  Secrets (`qbittorrent-secrets` etc.) carry
  `helm.sh/resource-policy: keep` and survive release uninstall —
  delete them explicitly if decommissioning:
  `kubectl delete secret -n arr-stack qbittorrent-secrets recyclarr-secrets seerr-secrets jellystat-secrets`.
- **Remove Authelia:** `helm uninstall -n authelia authelia`, then
  remove the AuthRequest annotations from app ingresses **first** or
  the apps return 500s. The `authelia` database and Secrets
  (`authelia-secrets`, `authelia-users`) remain until deleted manually.
- **Storage rollback:** re-pointing `nfs-csi` back (§3A) affects only
  newly provisioned volumes; a `prowlarr-data` PV created against
  Axonwall keeps mounting Axonwall until the PVC/PV is recreated.
  Shrinking `THIS_OPENEBS_NFS_DISK_SIZE` after provisioning does not
  shrink the backing PVC.
- **Databases:** dropping `seerr`/`jellystat`/`authelia` is
  irreversible once apps have written to them. Back up Supabase
  Postgres before first live run if it holds anything else.

## 9. UNVERIFIED register

Everything below is asserted by code/comments or standard tool behavior,
not by a live run. Update this list with evidence after the first
deployment; do not delete entries without a probe result.

1. Live `blueprint-supabase` deploy (§2.1): Service `supabase-postgres`
   / pod `supabase-postgres-0` in namespace `supabase` are proven by
   `helm template` render only, not a live cluster; and whether
   `THIS_SUPA_DB_USERNAME` can create tables in `seerr`/`jellystat`
   without extra grants.
2. Live deploy of both *arr variants and Authelia; resolved chart
   versions for app-template / seerr-chart at run time (§0.3).
3. Exact Deployment/Service/Pod naming for app-template and seerr-chart
   releases (probes assume release-name naming).
4. Hardlink support on the Axonwall export and on the in-cluster NFS
   server backing filesystem (§7.1), including UID/GID behavior.
5. gluetun tunnel-up log wording, in-container `wget`/`curl`/`stat`
   availability, and `/dev/net/tun` presence on target nodes (§7.2).
6. Seerr first-run persistence and Jellyfin connection form (§7.3);
   Recyclarr in-cluster base-URL form (§7.5).
7. Authelia cookie behavior on localhost+mkcert, AuthRequest flow,
   Jellyfin OIDC flow and SSO plugin install (§7.4), with
   `AUTHELIA_DOMAIN` set to a real domain (§0.2).
8. Secrets reaching Studio in the operator's actual launch mode
   (host process vs. Docker Compose, §4).
9. `openebs-hostpath` vs. `${THIS_NAMESPACE}-hostpath` StorageClass
   naming on the target cluster (§3), and whether
   `deployCsiDriverNfs` alone creates the `nfs-csi` class.
10. Ingress creation for the *arr apps (none in the blueprints, §0.4)
    and any NetworkPolicy interaction with `arr-stack`/`authelia`
    namespaces.
