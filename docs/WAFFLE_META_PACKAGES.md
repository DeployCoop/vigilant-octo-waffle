# Waffle Meta-Packages: Declarative Multi-Chart Cluster Orchestration & OpenEBS Storage Fabric

## Executive Overview
**Waffle Meta-Packages** (`waffle.yaml`) provide the missing link between individual Helm charts and complete multi-tenant cluster ecosystems. 

While Helm excels at managing single microservices and applications, modern cloud and datacenter platforms require orchestrated multi-tier deployment sequences:
1. **Foundation Fabric**: Provisioning storage engines (OpenEBS Dynamic LocalPV), ingress controllers, and CRDs.
2. **Data & State Tiers**: Initializing databases (PostgreSQL, MongoDB, Cassandra), caches (Redis), and distributed object stores (SeaweedFS).
3. **Core Services**: Spreading platform APIs, token routers, and authentication daemons.
4. **Tenant Applications**: Launching customer workloads, SaaS tenants, and edge services with domain-based ingress routing.

Vigilant Octo Waffle's **Waffle Engine** reads a declarative `waffle.yaml` pipeline manifest, resolves dependencies across sequential and parallel execution stages, streams real-time ANSI telemetry and logs, verifies pod readiness probes, and standardizes persistent volume claims on OpenEBS.

---

## 1. Specification Reference: `waffle.dev/v1`

A canonical `waffle.yaml` file defines metadata, global cluster settings, pre-flight environment checks, and an ordered list of stages and steps:

```yaml
apiVersion: waffle.dev/v1
kind: WafflePipeline
metadata:
  name: my-datacenter-platform
  version: 1.0.0
  description: "Enterprise multi-tier platform with databases, storage, and web layers"
  authors:
    - name: "DevOps Core"
      email: "ops@example.com"
  tags:
    - datacenter
    - openebs
    - multi-tenant

settings:
  defaultNamespace: default
  defaultStorageClass: openebs-hostpath
  defaultClusterIssuer: letsencrypt-prod
  globalTimeout: 30m
  rollbackOnFailure: true

preflight:
  storage:
    requireStorageClass: openebs-hostpath
    autoInstallOpenEBS: true
  ingress:
    requireController: nginx
  resources:
    minCpuCores: 4
    minMemoryGb: 8

stages:
  - id: 00-storage-foundation
    name: "Distributed Storage Fabric"
    description: "Deploy OpenEBS Dynamic LocalPV hostpath provisioner"
    mode: series
    steps:
      - id: openebs
        name: "OpenEBS LocalPV Provisioner"
        chart: ./openebs
        namespace: openebs
        createNamespace: true
        wait: true
        timeout: 5m
        healthCheck:
          type: storageClass
          name: openebs-hostpath

  - id: 10-data-and-state
    name: "Data & Caching Tier"
    description: "Database and object storage engines"
    mode: parallel
    dependsOn: [00-storage-foundation]
    steps:
      - id: postgres
        name: "PostgreSQL StatefulSet"
        chart: ./postgres
        namespace: database
        set:
          persistence.storageClass: openebs-hostpath
          persistence.size: 20Gi
        healthCheck:
          type: podReady
          timeout: 5m

      - id: redis
        name: "Redis State Cache"
        chart: ./redis
        namespace: database
        set:
          persistence.storageClass: openebs-hostpath

  - id: 20-application-tenants
    name: "Customer Applications & Web Services"
    mode: parallel
    dependsOn: [10-data-and-state]
    steps:
      - id: web-portal
        name: "Production Web Portal"
        chart: ./web-portal
        namespace: web
        domain: portal.example.com
        set:
          ingress.host: portal.example.com
```

### 1.1 Field Reference

| Path | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `apiVersion` | `string` | `waffle.dev/v1` | Schema version identifier. |
| `kind` | `string` | `WafflePipeline` | Object kind. |
| `metadata.name` | `string` | *required* | Unique identifier of the pipeline package. |
| `settings.defaultNamespace` | `string` | `default` | Fallback namespace for steps omitting an explicit namespace. |
| `settings.defaultStorageClass`| `string` | `openebs-hostpath`| Default storage class injected into persistent volume claims. |
| `settings.rollbackOnFailure` | `boolean` | `true` | If true, halts pipeline execution upon any step failure. |
| `preflight.storage.autoInstallOpenEBS` | `boolean` | `true` | Automatically provisions OpenEBS if `openebs-hostpath` is missing. |
| `stages[].mode` | `'series' \| 'parallel'` | `'series'` | Sequential execution vs. concurrent parallel dispatch. |
| `stages[].dependsOn` | `string[]` | `[]` | List of prerequisite stage IDs that must complete first. |
| `steps[].chart` | `string` | *required* | Path to local chart folder (`./my-chart`), repository chart name, or OCI ref (`oci://…`). |
| `steps[].version` | `string` | `optional` | Exact chart version pin (semver, e.g. `"5.3.0"` — quote it in YAML), passed to Helm as `--version`. Ranges and `latest` are rejected. When unset, Helm resolves the latest version (highest semver tag for a bare OCI ref). Vendored local charts are pinned by content and omit it (Helm silently ignores `--version` for a local chart directory, so it would be a false pin). |
| `steps[].domain` | `string` | `optional` | Target domain; automatically configures ingress routing. |
| `steps[].set` | `map` | `{}` | Helm `--set key=value` overrides. |
| `steps[].healthCheck.type` | `'podReady' \| 'storageClass' \| 'tcp' \| 'http'` | `'podReady'` | Verification strategy after Helm install. |

---

## 2. Storage Fabric Standardization: OpenEBS Dynamic LocalPV

All stateful workloads deployed via Waffle meta-packages standardize on **OpenEBS Dynamic LocalPV (`openebs-hostpath`)**.

### Why OpenEBS?
- **Raw NVMe/SSD Performance**: Bypasses distributed network overhead and kernel filesystem locks, granting near-bare-metal IOPS for databases (PostgreSQL, Cassandra, MongoDB) and streaming buffers (Kafka KRaft).
- **Dynamic Volume Provisioning**: Automatically provisions host directories when a PVC is created without manual PV creation.
- **`WaitForFirstConsumer` Binding**: Ensures pods and persistent volumes land on the exact same physical node where scheduled.

### Automatic Pre-flight Provisioning
When a Waffle pipeline requires `openebs-hostpath` (via `preflight.storage.requireStorageClass` or in any step's volume overrides), the Waffle Engine automatically checks:
```bash
kubectl get sc openebs-hostpath
```
If the StorageClass is absent, the Waffle Runner automatically provisions OpenEBS before executing Stage 0, either via a bundled `./openebs` chart or via `src/k3s_storage.sh install --engine openebs`.

---

## 3. Creating a Remote Waffle Git Repository

You can host and share your Waffle packages in standalone Git repositories (GitHub, GitLab, or self-hosted Gitea).

### 3.1 Recommended Repository Structure
```
my-waffle-repo/
├── waffle.yaml           # Master pipeline manifest
├── README.md             # Platform architecture runbook
├── charts/               # Local Helm charts
│   ├── openebs/
│   ├── database/
│   ├── api-server/
│   └── frontend/
└── values/               # Environment-specific overrides
    ├── staging.yaml
    └── production.yaml
```

### 3.2 Registering the Remote URL in Vigilant Octo Waffle

#### Via Web Studio UI:
1. Navigate to **Waffle Pipelines** (`/waffle`).
2. Click **Track Target** in the upper right.
3. Select **Remote Git Repo**.
4. Enter your Git Clone URL (e.g. `https://github.com/my-org/datacenter-waffle.git`).
5. Specify the target branch (`main`).
6. Click **Register Target**. Vigilant Octo Waffle will clone the repository, validate `waffle.yaml`, and display the live DAG canvas.

#### Via CLI:
```bash
# Register a local directory target
curl -X POST http://localhost:3000/api/waffle/sources \
  -H "Content-Type: application/json" \
  -d '{"type": "local", "pathOrUrl": "/path/to/charts", "name": "Local Charts"}'

# Register a remote Git repository
curl -X POST http://localhost:3000/api/waffle/sources \
  -H "Content-Type: application/json" \
  -d '{"type": "git", "pathOrUrl": "https://github.com/my-org/my-waffle.git", "branch": "main"}'
```

#### Syncing Upstream Changes:
Click the **Sync** button in the Web Studio or trigger:
```bash
curl -X POST http://localhost:3000/api/waffle/sync \
  -H "Content-Type: application/json" \
  -d '{"id": "waffle-target-id"}'
```

---

## 4. Pre-Packaged Community Blueprints

Vigilant Octo Waffle bundles 10 generic, open-source community blueprints ready to run out of the box:

### 1. NextJS Application + Supabase
- **Stage 0**: OpenEBS Dynamic LocalPV provisioner.
- **Stage 1**: Self-hosted Supabase with PostgreSQL 15 (`pgvector`), GoTrue authentication, and PostgREST API using `openebs-hostpath`. The Supabase step deploys the vendored chart (`charts/supabase/`, chart 0.8.0) with image pins carried from the VOW ArgoCD values — the database pin holds PostgreSQL 15 (`15.1.0.147`), not the chart default PG17 and not PG16 as this doc previously claimed.
- **Stage 2**: Next.js full-stack SSR application wired to Supabase Kong gateway with Ingress TLS.

### 2. Python Application + MongoDB
- **Stage 0**: OpenEBS LocalPV provisioner.
- **Stage 1**: Community MongoDB StatefulSet on persistent disk.
- **Stage 2**: FastAPI / Flask microservice with asynchronous connection pooling and health probes.

### 3. Jupyter Notebook + CassandraDB
- **Stage 0**: OpenEBS LocalPV storage fabric for high-speed commit logs.
- **Stage 1**: 3-node Apache Cassandra distributed NoSQL ring.
- **Stage 2**: GPU-ready JupyterLab data science environment pre-configured with `cassandra-driver`, pandas, and PyTorch.

### 4. kCTF Capture The Flag Setup
- **Stage 0**: OpenEBS storage fabric.
- **Stage 1**: Google kCTF infrastructure with `nsjail` kernel isolation, seccomp filters, and challenge health daemons.
- **Stage 2**: CTFd competition platform, team management, and dynamic scoreboard.
- **Stage 3**: Containerized challenge fleet (pwn, reverse engineering, web exploitation).

### 5. Zero-Trust Storage
- **Stage 0**: OpenEBS LocalPV provisioner.
- **Stage 1**: SeaweedFS distributed S3 object store with at-rest encryption.
- **Stage 2**: HashiCorp Vault secrets broker for dynamic short-lived token generation.
- **Stage 3**: Strict Zero-Trust Kubernetes NetworkPolicies enforcing default-deny ingress.

### 6. Home Lab Complete Setup
- **Stage 0**: OpenEBS LocalPV high-throughput video recording storage pool.
- **Stage 1**: Mosquitto MQTT message broker and Redis cache.
- **Stage 2**: Home Assistant Core for smart home device orchestration.
- **Stage 3**: Jellyfin media server and Frigate real-time AI vision NVR.
- **Stage 4**: Productivity suite: Nextcloud private cloud, OpenProject collaboration, and KitchenOwl meal planner.

### 7. *arr Media Stack — Axonwall NFS variant
- **Stage 0**: OpenEBS Dynamic LocalPV provisioner for per-app config PVCs; asserts the shared-`/data` StorageClass (`nfs-csi`) exists.
- **Stage 1**: Prowlarr indexer plus qBittorrent behind a gluetun WireGuard sidecar (one pod, one network namespace, run in **series** so Prowlarr creates the namespace and `prowlarr-data` before qBittorrent mounts it). Prowlarr creates the single shared `/data` PVC (500Gi, RWX); every other media app mounts it via `existingClaim: prowlarr-data` at the same path `/data`. `advancedMounts` scopes `/data` to qBittorrent and `/dev/net/tun` to gluetun (`FIREWALL_INPUT_PORTS=8080`, `allowPrivilegeEscalation: false`, `capabilities.drop: [ALL]`, `add: [NET_ADMIN]`). Optional steps (`includeFlaresolverr`, `includeSabnzbd`, `includeReadarr`), `vpnEnabled`, `gluetunOutboundSubnets`, and opt-in `ingress` (with optional Authelia AuthRequest annotations, skipping Jellyfin and Seerr) are available through `ArrStackOptions`.
- **Stage 2**: Sonarr / Radarr / Lidarr media managers plus Recyclarr as a daily CronJob (03:00 UTC, `args: ["sync"]` so it executes once and exits).
- **Stage 3**: Seerr request UI (`fullnameOverride: seerr`, `serviceAccount.automount: false`), Jellyfin media server, and Bazarr subtitles — all on the shared `/data` tree.
- **Stage 4**: Jellystat viewing statistics, backed by Supabase Postgres.
- All app-template pods apply `fsGroup: 1000`, `fsGroupChangePolicy: OnRootMismatch`, and `seccompProfile: RuntimeDefault`; rootless `home-operations` images and Recyclarr additionally enforce `runAsNonRoot: true`, `runAsUser/Group: 1000`, `allowPrivilegeEscalation: false`, and `capabilities.drop: [ALL]`.
- All ten apps run on bjw-s app-template (pinned 5.3.0) except Seerr (official seerr-chart, pinned 3.11.1) — each step's `version:` is passed to Helm as `--version`; config PVCs are small `openebs-hostpath` RWO volumes. `WG_CONF` (full `wg.conf`) and `RECYCLARR_YML` (full `recyclarr.yml`) come from `keys:` — unset means a hard failure, never a silent no-VPN / no-config deploy.

### 8. *arr Media Stack — OpenEBS RWX variant
- Same five stages and eleven steps as entry 7, built from the same shared helper (`packages/orchestrator/src/waffle/arr-stack.ts`) — same apps, image pins, mount paths, and `set:` keys. The difference is backing, not shape: the shared `/data` tree lives on the in-cluster NFS server (`init/openebs-nfs`) behind the same `nfs-csi` StorageClass, instead of the Axonwall NFS export. There is no separate OpenEBS RWX StorageClass in the repo — do not invent one; a PVC naming a class that does not exist stays Pending forever. The operator must set `THIS_OPENEBS_INSTALL_NFS=true` and `THIS_OPENEBS_NFS_DISK_SIZE` to at least the shared `/data` size (default is only 2Gi) and provision the NFS server before running this blueprint: the waffle schema has no manifest-apply step type, so the blueprint cannot provision the server itself.

### 9. Authelia SSO / 2FA (standalone, optional)
- **Stage 0**: Authelia 4.39.24 SSO / 2FA portal (official chart 0.11.23, vendored in `charts/authelia/`) as a single Deployment — one stage, one step by design. ForwardAuth / AuthRequest protection for the *arrs via ingress-nginx, plus an OIDC IdP for Jellyfin's SSO plugin.
- Postgres storage on Supabase Postgres (database `authelia`, role `authelia`); file users with argon2id hashes (watched directory mount); filesystem notifier to `/config/notification.txt`; access control is deny-by-default with two-factor for `*.<AUTHELIA_DOMAIN>`. `AUTHELIA_DOMAIN` (the real parent domain) must be set in the operator environment: the runner interpolates `${AUTHELIA_DOMAIN}` in the step's `set:` values (cookie domain, portal host, access-control rules, Jellyfin OIDC redirect) fail-closed — unset, `change_me`, or `example.com` aborts before any Helm call, including in dry-run. It is the only non-secret `${...}` allowed outside `keys:`; secrets still travel via `keys:` only.
- All secrets via pipeline `keys:` literals (`${...}` env refs, fail-closed). The OIDC JWKS private key and the users file are multi-line: they MUST be exported in the operator's shell environment — the `.env` loader splits on newlines and silently truncates them.

### 10. Standalone Supabase (the *arr/Authelia dependency)
- **Stage 0**: OpenEBS Dynamic LocalPV provisioner (shared stage helper).
- **Stage 1**: Full self-hosted Supabase (vendored chart `charts/supabase/`, chart 0.8.0, PostgreSQL 15 pin `15.1.0.147`) as release `supabase` in namespace `supabase`, built from the same shared step helper as entry 1 — identical image pins, persistence, probes, and fail-closed `keys:` secrets (`THIS_SUPA_*`, including minio user/password and the dashboard OpenAI key, so no chart demo secret renders). The one difference: `deployment.db.fullnameOverride: supabase-postgres`, so the DB Service is `supabase-postgres` and its pod `supabase-postgres-0` — exactly the `supabase-postgres.supabase.svc.cluster.local:5432` the *arr and Authelia blueprints hardcode. Entry 1 keeps its `nextjs-supabase` namespace and chart-derived `supabase-supabase-db` name unchanged.
- Run this FIRST, then `CREATE DATABASE seerr` / `jellystat` / `authelia` (+ the authelia role), then the *arr blueprint, then Authelia. See `docs/ARR_STACK_RUNBOOK.md`.

#### Limits shared by the new blueprints (do not soften these)
- **Ordering is the operator's job.** The standalone Supabase blueprint (`blueprint-supabase`) must run BEFORE the *arr blueprints and BEFORE Authelia: there is no cross-blueprint `dependsOn` in the schema and no preflight that asserts another blueprint ran. A wholly absent Supabase only fails at app start (`helm --wait`), not at preflight.
- **The operator must create the databases first.** Seerr and Jellystat create their own tables but never their database: `CREATE DATABASE seerr` / `CREATE DATABASE jellystat` in Supabase Postgres before running the *arr blueprints. Authelia likewise needs `CREATE DATABASE authelia` plus its role and grants (exact `psql` commands are in the Authelia blueprint description). Missing DB credentials fail closed via `keys:` before any Helm call; a missing database does not.
- **Remote chart versions are pinned per step.** A step's `version:` (exact semver) is passed to Helm as `--version`; without it a bare OCI ref resolves to the highest semver tag (app-template unpinned already resolves to 5.4.0, not the pinned 5.3.0 — Helm rejects `:tag` in OCI refs, so `version:` is the pin). The *arr steps pin app-template 5.3.0 / seerr-chart 3.11.1, and every `set:` key was validated against those versions with `helm template`. Authelia and Supabase are vendored, so their chart versions are pinned by content and their steps carry no `version:` — re-vendor to upgrade.
- **Authelia localhost cookie-domain behavior is unverified.** Whether Authelia session cookies work on the localhost-only + mkcert setup is unproven; live login, ForwardAuth, and OIDC flows are unverified until a live cluster run.
- **Live deploy, hardlink probe, and gluetun leak check are unverified.** No live cluster deploy of any new blueprint has happened; the shared-`/data` hardlink behavior across backends and the gluetun no-leak guarantee have not been probed live. Dry-run validation only proves the manifests validate and simulate — it deploys nothing.

---

## 5. Web Studio Operational Capabilities

The Web Studio (`/waffle`) offers complete operational control:
- **Interactive DAG Canvas**: Visualizes stage dependencies, parallel execution branches, and real-time step cards.
- **Live Elapsed Timers & Badges**: Tracks step durations down to the millisecond.
- **Floating Streaming Terminal Drawer**: Delivers unbuffered ANSI logs from Helm and kubectl via Server-Sent Events (`/api/waffle/stream`).
- **Dry-Run Simulation**: Renders templates and validates manifest syntaxes without modifying cluster state.
- **Victory Celebration**: Displays particle confetti upon 100% completion with direct clickable VIP domain links.

---

## 6. Automated Repository Watching, Chart Synchronization, & Continuous Rebuilding (`WaffleWatcher`)

When developing multi-repo platforms with local microservices, `WaffleWatcher` continuously monitors application repositories, synchronizes Helm chart templates, builds updated container images, imports them into K3s containerd, and triggers zero-downtime rolling restarts.

### 6.1 Architectural Lifecycle

```
[Service Repositories] ──► [WaffleWatcher Daemon]
                                 │
         ┌───────────────────────┴───────────────────────┐
         ▼                                               ▼
[1. Chart Template Sync]                      [2. Image Build & Import]
Copy <repo>/helm/* -> charts/<target>         Docker build -> localhost:5001
Preserve custom values.yaml                   sudo k3s ctr images import to all nodes
                                                         │
                                                         ▼
                                              [3. Zero-Downtime Rollout]
                                              kubectl rollout restart deployment/<release>
```

### 6.2 Key Capabilities
- **Git SHA & Working Tree Tracking**: Detects commit changes (`git rev-parse HEAD`) and uncommitted working tree edits via mtime.
- **Remote Polling (`--fetch`)**: Runs background `git fetch --depth 1` to track remote branches.
- **Chart Template Synchronization**: Automatically copies Helm chart templates from source repos (e.g. `helm/`, `apps/saas/helm`) to the central `charts/` directory while preserving cluster-specific `values.yaml`.
- **Multi-Node Containerd Import**: Directly imports newly built container images into `containerd` across the control plane and all cluster nodes via `k3s ctr -n k8s.io images import -`.
- **Automated Rollouts**: Restarts deployments via `kubectl rollout restart deployment/<release>` and monitors rolling readiness.
- **Umbrella Dependency Updates (`--umbrella`)**: Automatically runs `helm dependency update ./ecosystem` when subcharts change.

### 6.3 CLI Usage Reference

```bash
# Continuous watch daemon across all targets in charts/waffle.yaml
./up waffle:watch charts/waffle.yaml

# Run via vow CLI
vow waffle watch charts/waffle.yaml

# Target filtering
vow waffle watch charts/waffle.yaml --targets web-app,api-gateway

# Single-pass inspection / pre-commit check
vow waffle watch charts/waffle.yaml --once

# Dry-run inspection
vow waffle watch charts/waffle.yaml --dry-run --once

# Custom polling interval (seconds)
vow waffle watch charts/waffle.yaml --interval 10

# Skip deployment rollout
vow waffle watch charts/waffle.yaml --no-deploy
```

