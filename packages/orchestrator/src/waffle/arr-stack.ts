/**
 * Shared *arr stack stage builder (slices B/C).
 *
 * Both *arr blueprints (Axonwall NFS variant = slice B, OpenEBS RWX variant
 * = slice C) are built from this helper instead of copy-pasted stage lists.
 * The only per-variant inputs are the shared-/data storage class and the
 * prose that names the backing store; every app, image pin, mount path and
 * `set:` key is identical across variants.
 *
 * Design (verified 2026-12-10 against the real charts with helm 3.16.4):
 *
 * - Apps run on bjw-s app-template 5.3.0
 *   (`oci://ghcr.io/bjw-s-labs/helm/app-template`); Seerr runs on the
 *   official seerr-chart 3.11.1
 *   (`oci://ghcr.io/seerr-team/seerr/seerr-chart`, appVersion v3.5.2).
 *   Both are PINNED via each step's `version:` field, which the runner
 *   passes to helm as `--version <version>` — without it a bare OCI ref
 *   floats to the highest semver tag (app-template already resolves to
 *   5.4.0, not 5.3.0; helm rejects `:tag` in OCI refs).
 *   Every `set:` key below was rendered with `helm template --version` for
 *   the pinned chart version and inspected (image, env, Service port,
 *   PVC storageClass/accessMode, volumeMount assignment, CronJob schedule,
 *   secret/hostPath volumes). See the slice-B report for the render log.
 * - ONE shared /data tree: the Prowlarr step creates a single RWX PVC
 *   (`<release>-data`, i.e. `prowlarr-data` — the common library names
 *   PVCs `<release>-<persistence-id>`, confirmed by render) on the variant
 *   data StorageClass; every other media app mounts it via
 *   `persistence.data.existingClaim: prowlarr-data` at the same path
 *   `/data`. Config PVCs are small, `openebs-hostpath` RWO, one per app.
 * - SQLite everywhere (no *arr Postgres). The only Postgres consumers are
 *   Seerr and Jellystat, which point at the Supabase blueprint's Postgres
 *   (`supabase-postgres.supabase.svc.cluster.local:5432`); they create their
 *   own tables but never their database, so the operator must
 *   `CREATE DATABASE seerr` / `CREATE DATABASE jellystat` first (see the
 *   blueprint description). There is no cross-blueprint `dependsOn` in the
 *   schema and no check-only step type, so there is deliberately NO `10-data`
 *   stage: a stage needs >= 1 helm step and there is nothing to install
 *   here. The dependency lives in the blueprint/stage descriptions, the DB
 *   host `set:` values, and the fail-closed `keys:` below.
 * - qBittorrent + gluetun share one pod (one network namespace, so all
 *   qBittorrent traffic goes through the tunnel). gluetun runs as a second
 *   container under `controllers.main.containers` with NET_ADMIN and a
 *   /dev/net/tun hostPath mount. `wg.conf` comes from `keys:` — if the
 *   `WG_CONF` env var is unset the runner throws before any helm call
 *   (see waffle/secrets.ts); there is no silent no-VPN deploy. The manual
 *   `vpn:none` escape is: remove the gluetun container and the `keys:`
 *   entry from the qbittorrent step.
 * - Recyclarr runs as a CronJob (`controllers.main.type: cronjob`,
 *   daily 03:00 UTC). Its `recyclarr.yml` likewise comes from `keys:`
 *   (`RECYCLARR_YML` unset = hard failure). It is API-only (talks to
 *   Sonarr/Radarr over HTTP) so it mounts no /data tree.
 * - Bazarr gets no `<APP>__AUTH__*` vars: it is Python, not .NET — its auth
 *   is `auth.type` in config.yaml / the UI (none/basic/form/OIDC), and the
 *   Servarr `__` env-var pattern does not exist for it. Its auth is left to
 *   first-run UI configuration.
 * - Auth for the .NET Servarr apps is
 *   `<APP>__AUTH__METHOD=External` +
 *   `<APP>__AUTH__REQUIRED=DisabledForLocalAddresses`.
 *
 * Known gaps (NOT hidden — see the slice-B report):
 *
 * - `preflight.storage` has a single `requireStorageClass` slot and the
 *   runner only acts on the `openebs` substring, so there is no preflight
 *   that asserts the NFS StorageClass or the Supabase dependency. The
 *   nfs-csi class IS asserted by the Prowlarr step's `storageClass`
 *   healthCheck, and missing Supabase DB credentials fail closed via
 *   `keys:`; a wholly absent Supabase still only fails at app start
 *   (helm --wait timeout), not at preflight.
 * - The `supabase-postgres` Service name is pinned by the standalone
 *   Supabase blueprint (blueprint-supabase sets
 *   deployment.db.fullnameOverride: supabase-postgres in namespace
 *   supabase, so the pod is supabase-postgres-0); confirm with
 *   `kubectl get svc -n supabase` before the first run anyway — a
 *   pre-existing Supabase from another path may not match.
 * - Slice C (OpenEBS RWX) reuses the SAME `nfs-csi` class as slice B —
 *   the repo has no separate OpenEBS RWX StorageClass; the difference is
 *   backing (in-cluster nfs-server vs Axonwall export). The waffle schema
 *   CANNOT provision the in-cluster NFS server: there is no manifest-apply
 *   step type and no field that passes installNfs to OpenEBS (the runner
 *   never calls storage.ts deployOpenEbs; preflight only helm-installs the
 *   OpenEBS chart, or falls back to k3s_storage.sh which does honor
 *   THIS_OPENEBS_INSTALL_NFS but only when no local chart is found). The
 *   operator must set THIS_OPENEBS_INSTALL_NFS=true and provision the
 *   server before running the blueprint. The NFS server's backing PVC
 *   defaults to 2Gi (THIS_OPENEBS_NFS_DISK_SIZE) — raise it to >= the
 *   shared /data size first, or the share fills up under the media tree.
 */
import type { WaffleStage, WaffleStep } from './schema.js';

// ============================================================================
// Chart + cluster constants
// ============================================================================

/** Namespace every *arr release lives in. */
export const ARR_NAMESPACE = 'arr-stack';

/** bjw-s app-template chart (OCI ref; pinned by ARR_APP_TEMPLATE_VERSION). */
export const ARR_APP_TEMPLATE_CHART = 'oci://ghcr.io/bjw-s-labs/helm/app-template';
/** Pinned app-template version — every app-template step carries it as `version:`. */
export const ARR_APP_TEMPLATE_VERSION = '5.3.0';

/** Official Seerr chart (OCI ref; pinned by ARR_SEERR_CHART_VERSION). */
export const ARR_SEERR_CHART = 'oci://ghcr.io/seerr-team/seerr/seerr-chart';
/** Pinned seerr-chart version — the Seerr step carries it as `version:`. */
export const ARR_SEERR_CHART_VERSION = '3.11.1';

/** Supabase Postgres, deployed by the standalone Supabase blueprint (blueprint-supabase). */
export const ARR_SUPABASE_HOST = 'supabase-postgres.supabase.svc.cluster.local';
export const ARR_SUPABASE_PORT = 5432;

/** Config PVCs live on OpenEBS hostpath in both variants. */
export const ARR_CONFIG_STORAGE_CLASS = 'openebs-hostpath';
/** NFS (CSI) StorageClass for the shared /data tree in the slice-B variant. */
export const ARR_NFS_STORAGE_CLASS = 'nfs-csi';

/**
 * StorageClass for the shared /data tree in the slice-C (OpenEBS RWX)
 * variant. This is DELIBERATELY the same class as ARR_NFS_STORAGE_CLASS:
 * the repo defines exactly one NFS/RWX StorageClass, `nfs-csi`
 * (argo/csi-driver-nfs/argocd.yaml), and it already points at the
 * in-cluster NFS server (`server: nfs-server.nfs-server.svc.cluster.local`,
 * `share: /`). There is NO separate `openebs-nfs` / `openebs-rwx`
 * StorageClass anywhere in the repo — grep for `storageClass:` /
 * `StorageClass` definitions finds only `nfs-csi` (plus the OpenEBS
 * hostpath/LVM classes, which are RWO). Slices B and C therefore differ
 * in BACKING, not in class name: B re-points `nfs-csi` at the Axonwall NFS
 * export; C leaves `nfs-csi` pointed at the in-cluster NFS server
 * (init/openebs-nfs: Deployment `nfs-server` in namespace `nfs-server`,
 * image itsthenetwork/nfs-server-alpine, Service nfs-server:2049), whose
 * own backing PVC (`${THIS_NAME}-nfs-server-claim`) sits on
 * `${THIS_NFS_STORAGECLASS}` (default `${THIS_HOSTPATH_STORAGECLASS}`,
 * i.e. OpenEBS hostpath LocalPV — see src/default.env). Do NOT invent a
 * second class name: a PVC naming a class that does not exist stays
 * Pending forever.
 *
 * Operator prerequisite that follows from the backing chain: the NFS
 * server's backing PVC defaults to ${THIS_OPENEBS_NFS_DISK_SIZE} = 2Gi
 * (src/default.env), far below the 500Gi /data PVC this stack requests.
 * Set THIS_OPENEBS_NFS_DISK_SIZE to >= the shared /data size BEFORE the
 * NFS server is deployed, or the share will run out of space under the
 * media tree (the NFS CSI provisioner creates subdirectories and does not
 * enforce the share's real capacity at PVC-bind time).
 */
export const ARR_OPENEBs_RWX_STORAGE_CLASS = 'nfs-csi';

/**
 * Release that owns (creates) the shared /data PVC. The common library
 * names PVCs `<release>-<persistence-id>`, so the claim is `prowlarr-data`.
 */
export const ARR_DATA_CLAIM_OWNER_RELEASE = 'prowlarr';
export const ARR_DATA_CLAIM_NAME = 'prowlarr-data';
/** Size of the single shared /data PVC (media tree). */
export const ARR_DATA_SIZE = '500Gi';

// ============================================================================
// Image pins (all verified live 2026-12-10; digests are OCI-index digests)
// ============================================================================

export interface ArrImagePin {
  repository: string;
  tag: string;
  /** OCI-index / manifest digest observed at verification time. */
  digest: string;
  /** Where the tag was verified. */
  verifiedVia: string;
}

export const ARR_IMAGE_PINS = {
  sonarr: {
    repository: 'ghcr.io/home-operations/sonarr',
    tag: '4.0.16',
    digest: 'sha256:d2027e2234da6dc10938a045d1fa07667792f0b1e46f95e22ad6fc6bcebf29c7',
    verifiedVia: 'GHCR manifest 200',
  },
  radarr: {
    repository: 'ghcr.io/home-operations/radarr',
    tag: '6.1.1',
    digest: 'sha256:e3d1bc2b5b5c9815a22c4639edb8fc07fcf3138e412724cc8bc09c3727784cfa',
    verifiedVia: 'GHCR manifest 200',
  },
  lidarr: {
    repository: 'ghcr.io/home-operations/lidarr',
    tag: '3.1.1',
    digest: 'sha256:24dac40b4512a59ca652910a67ac053b3e0468426a0549174bf97c2d8e88b2ff',
    verifiedVia: 'GHCR manifest 200',
  },
  prowlarr: {
    repository: 'ghcr.io/home-operations/prowlarr',
    tag: '2.3.2',
    digest: 'sha256:a8a05938afe99d18d0d5d0614b24ae37afe69541f403b0a0546f8780b5b0dcf7',
    verifiedVia: 'GHCR manifest 200',
  },
  bazarr: {
    repository: 'ghcr.io/home-operations/bazarr',
    tag: '1.5.3',
    digest: 'sha256:9308db76a5f98450e4f14b7a0a0e3bdd13715c1457e746d74ba51ee47cf24cb7',
    verifiedVia: 'GHCR manifest 200',
  },
  // home-operations publishes NO jellyfin image (GHCR: DENIED) — official image.
  jellyfin: {
    repository: 'jellyfin/jellyfin',
    tag: '10.11.6',
    digest: 'sha256:8daa84b40dedbb1307d8958728be583f98334a2b0ae17a8c584fbcb64103b678',
    verifiedVia: 'GHCR manifest 200 (ghcr.io/jellyfin/jellyfin) + Docker Hub tag 2026-01-19',
  },
  qbittorrent: {
    repository: 'ghcr.io/home-operations/qbittorrent',
    tag: '5.3.1',
    digest: 'sha256:a76fc7c8b732233d26d795f3d829cc713dfa76f018bfbe267c891590767b9101',
    verifiedVia: 'GHCR manifest 200',
  },
  gluetun: {
    repository: 'qmcgaw/gluetun',
    tag: 'v3.41.3',
    digest: 'sha256:1baa76576dea1dfbafbd62bb635daf40fd87171f63273c2fdfe630418783011e',
    verifiedVia: 'Docker Hub tag v3.41.3, last updated 2026-07-30 (latest stable; 3.41.4-rc2 is a pre-release)',
  },
  // home-operations publishes NO recyclarr image (GHCR: no tags) — official image.
  recyclarr: {
    repository: 'recyclarr/recyclarr',
    tag: '7.4.0',
    digest: 'sha256:75b7f52e0596599eb07ebab1447b8c390d25387415223ffd22520e7f9e0e033d',
    verifiedVia: 'GHCR manifest 200 (latest stable tag)',
  },
  // home-operations publishes NO jellystat image — official Docker Hub image.
  jellystat: {
    repository: 'cyfershepard/jellystat',
    tag: '1.1.12',
    digest: 'sha256:ba1c2763de1a2286e07ee704e87f94c8be51e074c2176dd2942515a5f2508918',
    verifiedVia: 'Docker Hub tag 1.1.12 (latest stable)',
  },
  seerr: {
    repository: 'ghcr.io/seerr-team/seerr',
    tag: 'v3.5.2',
    digest: 'sha256:ccddd8e5c5b026790b447f4c97937751083227584c793864db218b460def7959',
    verifiedVia: 'GHCR manifest 200 (= seerr-chart 3.11.1 appVersion)',
  },
} as const satisfies Record<string, ArrImagePin>;

// ============================================================================
// Options
// ============================================================================

/** Which backing store holds the shared /data tree. */
export type ArrStorageVariant = 'nfs' | 'openebs-rwx';

export interface ArrStackOptions {
  /** Storage variant. Slice B: 'nfs'. Slice C: 'openebs-rwx'. */
  variant: ArrStorageVariant;
  /** Namespace for every *arr release. Default: 'arr-stack'. */
  namespace?: string;
  /**
   * StorageClass for the single shared /data PVC. Slice B: 'nfs-csi'.
   * Slice C passes the OpenEBS RWX StorageClass name.
   */
  dataStorageClass: string;
  /** StorageClass for per-app config PVCs. Default: 'openebs-hostpath'. */
  configStorageClass?: string;
  /** Size of the shared /data PVC. Default: '500Gi'. */
  dataSize?: string;
  /** TZ for every container. Default: 'UTC'. */
  timezone?: string;
  /** Supabase Postgres host for Seerr/Jellystat. Default: ARR_SUPABASE_HOST. */
  supabaseHost?: string;
  /** Env var holding the Supabase DB username (runner `keys:` source). */
  supabaseDbUserEnvVar?: string;
  /** Env var holding the Supabase DB password (runner `keys:` source). */
  supabaseDbPasswordEnvVar?: string;
  /** Env var holding the Jellystat JWT secret (runner `keys:` source). */
  jellystatJwtEnvVar?: string;
  /** Env var holding the full wg.conf file contents (runner `keys:` source). */
  wgConfEnvVar?: string;
  /** Env var holding the full recyclarr.yml file contents (runner `keys:` source). */
  recyclarrConfigEnvVar?: string;
}

// ============================================================================
// Stage builder
// ============================================================================

/**
 * Builds the *arr stages for the given variant. Stage order in the returned
 * array IS the execution order (the runner runs stages in array order;
 * `dependsOn` is validated but not honored by the runner — it documents the
 * DAG). Stage `10-data` is intentionally absent: see the header comment.
 */
export function buildArrStackStages(options: ArrStackOptions): WaffleStage[] {
  const ns = options.namespace ?? ARR_NAMESPACE;
  const configSc = options.configStorageClass ?? ARR_CONFIG_STORAGE_CLASS;
  const dataSc = options.dataStorageClass;
  const dataSize = options.dataSize ?? ARR_DATA_SIZE;
  const tz = options.timezone ?? 'UTC';
  const supabaseHost = options.supabaseHost ?? ARR_SUPABASE_HOST;
  const dbUserVar = options.supabaseDbUserEnvVar ?? 'THIS_SUPA_DB_USERNAME';
  const dbPassVar = options.supabaseDbPasswordEnvVar ?? 'THIS_SUPA_DB_PASSWORD';
  const jwtVar = options.jellystatJwtEnvVar ?? 'JELLYSTAT_JWT_SECRET';
  const wgVar = options.wgConfEnvVar ?? 'WG_CONF';
  const recyclarrVar = options.recyclarrConfigEnvVar ?? 'RECYCLARR_YML';

  const dataStoreNote =
    options.variant === 'nfs'
      ? 'The shared /data tree lives on the `nfs-csi` StorageClass, backed by the Axonwall NFS export. ' +
        'The export itself (server/share) is operator-supplied: it is a parameter of the `nfs-csi` ' +
        'StorageClass in argo/csi-driver-nfs/argocd.yaml, NOT a blueprint value — re-point that ' +
        'StorageClass at the Axonwall server/export before running this blueprint. ' +
        'This repo currently points nfs-csi at the in-cluster nfs-server; that is NOT Axonwall.'
      : 'The shared /data tree lives on the `nfs-csi` StorageClass, backed by the IN-CLUSTER NFS ' +
        'server (init/openebs-nfs), NOT by Axonwall. `nfs-csi` is the repo\'s only NFS/RWX class ' +
        '(argo/csi-driver-nfs/argocd.yaml: server nfs-server.nfs-server.svc.cluster.local, share /); ' +
        'there is no separate OpenEBS RWX class — slice C reuses `nfs-csi` with its in-cluster ' +
        'backing. The NFS server itself is backed by an OpenEBS hostpath LocalPV, so the whole ' +
        '/data tree ultimately lives on local disk behind one NFS hop. PREREQUISITE, before ' +
        'running this blueprint: set THIS_OPENEBS_INSTALL_NFS=true and THIS_OPENEBS_NFS_DISK_SIZE ' +
        'to >= the shared /data size (default is only 2Gi) and provision the NFS server through ' +
        'the OpenEBS provisioning path (storage.ts deployOpenEbs with installNfs, or ' +
        'src/k3s_storage.sh install --engine openebs / src/openebs.sh, which apply init/openebs-nfs). ' +
        'The waffle schema has NO step type that applies raw manifests and NO field that passes ' +
        'installNfs to OpenEBS, so stage 00 below CANNOT provision the NFS server itself — it only ' +
        'installs/verifies OpenEBS and asserts the `nfs-csi` class exists. If the NFS server is ' +
        'absent, the Prowlarr PVC stays Pending and the run fails at helm --wait, not at preflight.';

  // Stage-00 extra prose for the OpenEBS RWX variant only. Slice B's
  // description is left byte-identical; this string is appended for C.
  const storageFoundationExtra =
    options.variant === 'openebs-rwx'
      ? ' The in-cluster NFS server is NOT provisioned by this stage: the waffle schema has no ' +
        'manifest-apply step and the runner never calls deployOpenEbs/installNfs, so the operator ' +
        'must have set THIS_OPENEBS_INSTALL_NFS=true (and THIS_OPENEBS_NFS_DISK_SIZE >= 500Gi) and ' +
        'provisioned the server beforehand (see the /data note above). This stage installs/verifies ' +
        'OpenEBS and asserts the `nfs-csi` class exists; it cannot assert the nfs-server Deployment is up.'
      : '';

  const supabaseNote =
    'Requires the Supabase blueprint to have run first: Seerr and Jellystat connect to ' +
    `Supabase Postgres at ${supabaseHost}:${ARR_SUPABASE_PORT}. The operator must CREATE DATABASE ` +
    'seerr and CREATE DATABASE jellystat in Supabase Postgres first (both apps create their own ' +
    'tables, never the database). Missing DB credentials fail closed via step `keys:` before any ' +
    'helm call; a wholly absent Supabase fails at app start (helm --wait), not at preflight — ' +
    'there is no cross-blueprint preflight in the schema.';

  return [
    {
      id: '00-storage-foundation',
      name: 'Storage Foundation',
      description:
        'Provision OpenEBS Dynamic LocalPV for per-app config PVCs and assert the shared-/data ' +
        `StorageClass (${dataSc}) exists. ${dataStoreNote}${storageFoundationExtra}`,
      mode: 'series',
      steps: [
        {
          id: 'openebs',
          name: 'OpenEBS LocalPV Provisioner',
          chart: 'openebs',
          releaseName: 'openebs',
          namespace: 'openebs',
          createNamespace: true,
          wait: true,
          timeout: '5m',
          healthCheck: {
            type: 'storageClass',
            name: 'openebs-hostpath',
            timeout: '3m',
            expectedStatus: 200,
          },
        },
      ],
    },
    {
      id: '20-indexers-download',
      name: 'Indexers & Download Client',
      description:
        'Prowlarr indexer plus qBittorrent behind a gluetun WireGuard sidecar. ' +
        'Prowlarr creates the single shared /data PVC; qBittorrent mounts it via existingClaim. ' +
        'gluetun needs the WG_CONF env var (full wg.conf contents): unset = hard failure, no silent no-VPN deploy.',
      mode: 'parallel',
      dependsOn: ['00-storage-foundation'],
      steps: [
        prowlarrStep(ns, configSc, dataSc, dataSize, tz),
        qbittorrentStep(ns, configSc, tz, wgVar),
      ],
    },
    {
      id: '30-managers',
      name: 'Media Managers',
      description:
        'Sonarr / Radarr / Lidarr plus Recyclarr (daily CronJob) — all sharing the one /data tree ' +
        'at /data. Recyclarr needs the RECYCLARR_YML env var (full recyclarr.yml contents): unset = hard failure.',
      mode: 'parallel',
      dependsOn: ['20-indexers-download'],
      steps: [
        servarrStep('sonarr', 'SONARR', 8989, ns, configSc, tz),
        servarrStep('radarr', 'RADARR', 7878, ns, configSc, tz),
        servarrStep('lidarr', 'LIDARR', 8686, ns, configSc, tz),
        recyclarrStep(ns, configSc, tz, recyclarrVar),
      ],
    },
    {
      id: '40-requests-playback',
      name: 'Requests & Playback',
      description: `Seerr request UI, Jellyfin media server, Bazarr subtitles — all on the shared /data tree. ${supabaseNote}`,
      mode: 'parallel',
      dependsOn: ['30-managers'],
      steps: [
        seerrStep(ns, configSc, supabaseHost, dbUserVar, dbPassVar),
        jellyfinStep(ns, configSc, tz),
        bazarrStep(ns, configSc, tz),
      ],
    },
    {
      id: '50-stats',
      name: 'Statistics',
      description: `Jellystat viewing statistics, backed by Supabase Postgres (not a local DB). ${supabaseNote}`,
      mode: 'series',
      dependsOn: ['40-requests-playback'],
      steps: [jellystatStep(ns, configSc, tz, supabaseHost, dbUserVar, dbPassVar, jwtVar)],
    },
  ];
}

// ============================================================================
// Step builders (one per app)
// ============================================================================

function podReady(timeout = '3m'): WaffleStep['healthCheck'] {
  return { type: 'podReady', timeout, expectedStatus: 200 };
}

/** Prowlarr — also the owner/creator of the shared /data PVC. */
function prowlarrStep(
  ns: string,
  configSc: string,
  dataSc: string,
  dataSize: string,
  tz: string,
): WaffleStep {
  const pin = ARR_IMAGE_PINS.prowlarr;
  return {
    id: 'prowlarr',
    name: 'Prowlarr Indexer',
    chart: ARR_APP_TEMPLATE_CHART,
    version: ARR_APP_TEMPLATE_VERSION,
    releaseName: 'prowlarr',
    namespace: ns,
    createNamespace: true,
    wait: true,
    timeout: '8m',
    set: {
      'controllers.main.containers.main.image.repository': pin.repository,
      'controllers.main.containers.main.image.tag': pin.tag,
      'controllers.main.containers.main.env.TZ': tz,
      'controllers.main.containers.main.env.PROWLARR__AUTH__METHOD': 'External',
      'controllers.main.containers.main.env.PROWLARR__AUTH__REQUIRED': 'DisabledForLocalAddresses',
      'service.main.ports.http.port': 9696,
      'service.main.ports.http.protocol': 'HTTP',
      'persistence.config.size': '2Gi',
      'persistence.config.storageClass': configSc,
      'persistence.config.accessMode': 'ReadWriteOnce',
      // The single shared /data PVC. retain=true so uninstalling Prowlarr
      // never deletes the media tree; other apps mount it via existingClaim.
      'persistence.data.size': dataSize,
      'persistence.data.storageClass': dataSc,
      'persistence.data.accessMode': 'ReadWriteMany',
      'persistence.data.retain': true,
    },
    // Asserts the variant data StorageClass exists before any media app runs.
    // (Replaces the default podReady check for this one step; helm --wait
    // still gates on the Deployment itself.)
    healthCheck: {
      type: 'storageClass',
      name: dataSc,
      timeout: '3m',
      expectedStatus: 200,
    },
  };
}

/** qBittorrent + gluetun WireGuard sidecar (same pod = shared network namespace). */
function qbittorrentStep(ns: string, configSc: string, tz: string, wgVar: string): WaffleStep {
  const pin = ARR_IMAGE_PINS.qbittorrent;
  const gluetun = ARR_IMAGE_PINS.gluetun;
  return {
    id: 'qbittorrent',
    name: 'qBittorrent + gluetun VPN',
    chart: ARR_APP_TEMPLATE_CHART,
    version: ARR_APP_TEMPLATE_VERSION,
    releaseName: 'qbittorrent',
    namespace: ns,
    createNamespace: false,
    wait: true,
    timeout: '8m',
    // Fail-closed: WG_CONF unset (or a change_me placeholder) throws in the
    // runner before helm runs. vpn:none escape (manual): remove the gluetun
    // container below AND this keys entry.
    keys: { 'wg.conf': `\${${wgVar}}` },
    set: {
      'controllers.main.containers.main.image.repository': pin.repository,
      'controllers.main.containers.main.image.tag': pin.tag,
      'controllers.main.containers.main.env.TZ': tz,
      'controllers.main.containers.gluetun.image.repository': gluetun.repository,
      'controllers.main.containers.gluetun.image.tag': gluetun.tag,
      'controllers.main.containers.gluetun.env.TZ': tz,
      'controllers.main.containers.gluetun.env.VPN_SERVICE_PROVIDER': 'custom',
      'controllers.main.containers.gluetun.env.VPN_TYPE': 'wireguard',
      'controllers.main.containers.gluetun.securityContext.capabilities.add[0]': 'NET_ADMIN',
      'service.main.ports.http.port': 8080,
      'service.main.ports.http.protocol': 'HTTP',
      'persistence.config.size': '2Gi',
      'persistence.config.storageClass': configSc,
      'persistence.config.accessMode': 'ReadWriteOnce',
      // Scope the config PVC to the main container only (default would also
      // mount it into gluetun).
      'persistence.config.advancedMounts.main.main[0].path': '/config',
      'persistence.data.existingClaim': ARR_DATA_CLAIM_NAME,
      // wg.conf secret -> /gluetun/wireguard/wg0.conf in the gluetun container.
      'persistence.wgconf.type': 'secret',
      'persistence.wgconf.name': 'qbittorrent-secrets',
      'persistence.wgconf.items[0].key': 'wg.conf',
      'persistence.wgconf.items[0].path': 'wg0.conf',
      'persistence.wgconf.advancedMounts.main.gluetun[0].path': '/gluetun/wireguard',
      // /dev/net/tun device node for the WireGuard tunnel.
      'persistence.tun.type': 'hostPath',
      'persistence.tun.hostPath': '/dev/net/tun',
      'persistence.tun.hostPathType': 'CharDevice',
    },
    healthCheck: podReady(),
  };
}

/** Sonarr / Radarr / Lidarr — .NET Servarr apps, identical shape. */
function servarrStep(
  id: 'sonarr' | 'radarr' | 'lidarr',
  prefix: 'SONARR' | 'RADARR' | 'LIDARR',
  port: number,
  ns: string,
  configSc: string,
  tz: string,
): WaffleStep {
  const pin = ARR_IMAGE_PINS[id];
  const names: Record<'sonarr' | 'radarr' | 'lidarr', string> = {
    sonarr: 'Sonarr TV Manager',
    radarr: 'Radarr Movie Manager',
    lidarr: 'Lidarr Music Manager',
  };
  return {
    id,
    name: names[id],
    chart: ARR_APP_TEMPLATE_CHART,
    version: ARR_APP_TEMPLATE_VERSION,
    releaseName: id,
    namespace: ns,
    createNamespace: false,
    wait: true,
    timeout: '8m',
    set: {
      'controllers.main.containers.main.image.repository': pin.repository,
      'controllers.main.containers.main.image.tag': pin.tag,
      'controllers.main.containers.main.env.TZ': tz,
      [`controllers.main.containers.main.env.${prefix}__AUTH__METHOD`]: 'External',
      [`controllers.main.containers.main.env.${prefix}__AUTH__REQUIRED`]: 'DisabledForLocalAddresses',
      'service.main.ports.http.port': port,
      'service.main.ports.http.protocol': 'HTTP',
      'persistence.config.size': '2Gi',
      'persistence.config.storageClass': configSc,
      'persistence.config.accessMode': 'ReadWriteOnce',
      'persistence.data.existingClaim': ARR_DATA_CLAIM_NAME,
    },
    healthCheck: podReady(),
  };
}

/** Bazarr — Python, so the Servarr `__AUTH__` env pattern does not apply. */
function bazarrStep(ns: string, configSc: string, tz: string): WaffleStep {
  const pin = ARR_IMAGE_PINS.bazarr;
  return {
    id: 'bazarr',
    name: 'Bazarr Subtitles',
    chart: ARR_APP_TEMPLATE_CHART,
    version: ARR_APP_TEMPLATE_VERSION,
    releaseName: 'bazarr',
    namespace: ns,
    createNamespace: false,
    wait: true,
    timeout: '8m',
    set: {
      'controllers.main.containers.main.image.repository': pin.repository,
      'controllers.main.containers.main.image.tag': pin.tag,
      // No <APP>__AUTH__* vars: Bazarr auth is auth.type in config.yaml /
      // the UI (none/basic/form/OIDC), set at first run — there is no
      // equivalent env-var override.
      'controllers.main.containers.main.env.TZ': tz,
      'service.main.ports.http.port': 6767,
      'service.main.ports.http.protocol': 'HTTP',
      'persistence.config.size': '2Gi',
      'persistence.config.storageClass': configSc,
      'persistence.config.accessMode': 'ReadWriteOnce',
      'persistence.data.existingClaim': ARR_DATA_CLAIM_NAME,
    },
    healthCheck: podReady(),
  };
}

/** Jellyfin — official image (home-operations publishes no jellyfin build). */
function jellyfinStep(ns: string, configSc: string, tz: string): WaffleStep {
  const pin = ARR_IMAGE_PINS.jellyfin;
  return {
    id: 'jellyfin',
    name: 'Jellyfin Media Server',
    chart: ARR_APP_TEMPLATE_CHART,
    version: ARR_APP_TEMPLATE_VERSION,
    releaseName: 'jellyfin',
    namespace: ns,
    createNamespace: false,
    wait: true,
    timeout: '8m',
    set: {
      'controllers.main.containers.main.image.repository': pin.repository,
      'controllers.main.containers.main.image.tag': pin.tag,
      'controllers.main.containers.main.env.TZ': tz,
      'service.main.ports.http.port': 8096,
      'service.main.ports.http.protocol': 'HTTP',
      'persistence.config.size': '10Gi',
      'persistence.config.storageClass': configSc,
      'persistence.config.accessMode': 'ReadWriteOnce',
      'persistence.data.existingClaim': ARR_DATA_CLAIM_NAME,
    },
    healthCheck: podReady(),
  };
}

/** Recyclarr — daily CronJob, config from `keys:` (fail-closed). */
function recyclarrStep(ns: string, configSc: string, tz: string, configVar: string): WaffleStep {
  const pin = ARR_IMAGE_PINS.recyclarr;
  return {
    id: 'recyclarr',
    name: 'Recyclarr TRaSH Sync',
    chart: ARR_APP_TEMPLATE_CHART,
    version: ARR_APP_TEMPLATE_VERSION,
    releaseName: 'recyclarr',
    namespace: ns,
    createNamespace: false,
    wait: true,
    timeout: '5m',
    // Fail-closed: RECYCLARR_YML unset throws before helm runs.
    keys: { 'recyclarr.yml': `\${${configVar}}` },
    set: {
      'controllers.main.type': 'cronjob',
      'controllers.main.cronjob.schedule': '0 3 * * *',
      'controllers.main.cronjob.timeZone': 'UTC',
      'controllers.main.containers.main.image.repository': pin.repository,
      'controllers.main.containers.main.image.tag': pin.tag,
      'controllers.main.containers.main.env.TZ': tz,
      'persistence.config.size': '1Gi',
      'persistence.config.storageClass': configSc,
      'persistence.config.accessMode': 'ReadWriteOnce',
      // recyclarr.yml as a single file inside /config (subPath so the
      // secret volume does not shadow the config PVC mount).
      'persistence.recyclarr-config.type': 'secret',
      'persistence.recyclarr-config.name': 'recyclarr-secrets',
      'persistence.recyclarr-config.items[0].key': 'recyclarr.yml',
      'persistence.recyclarr-config.items[0].path': 'recyclarr.yml',
      'persistence.recyclarr-config.advancedMounts.main.main[0].path': '/config/recyclarr.yml',
      'persistence.recyclarr-config.advancedMounts.main.main[0].subPath': 'recyclarr.yml',
    },
    // No healthCheck: a CronJob has no Deployment for the default rollout
    // check and no long-lived pods for podReady; the runner logs a debug
    // trace for the rollout miss and continues.
  };
}

/** Seerr — official seerr-chart; Postgres via extraEnv + `keys:` secret. */
function seerrStep(
  ns: string,
  configSc: string,
  supabaseHost: string,
  dbUserVar: string,
  dbPassVar: string,
): WaffleStep {
  const pin = ARR_IMAGE_PINS.seerr;
  return {
    id: 'seerr',
    name: 'Seerr Requests',
    chart: ARR_SEERR_CHART,
    version: ARR_SEERR_CHART_VERSION,
    releaseName: 'seerr',
    namespace: ns,
    createNamespace: false,
    wait: true,
    timeout: '8m',
    // Fail-closed: Supabase DB credentials unset throws before helm runs.
    keys: {
      DB_USER: `\${${dbUserVar}}`,
      DB_PASS: `\${${dbPassVar}}`,
    },
    set: {
      // seerr-chart splits the image into image.registry (default ghcr.io)
      // + image.repository: setting the full ghcr.io/... path here renders
      // a doubled registry (ghcr.io/ghcr.io/...). Repository only.
      'image.repository': 'seerr-team/seerr',
      'image.tag': pin.tag,
      // DB_PORT omitted: Seerr defaults it to 5432 (docs.seerr.dev).
      'extraEnv[0].name': 'DB_TYPE',
      'extraEnv[0].value': 'postgres',
      'extraEnv[1].name': 'DB_HOST',
      'extraEnv[1].value': supabaseHost,
      'extraEnv[2].name': 'DB_NAME',
      'extraEnv[2].value': 'seerr',
      'extraEnvFrom[0].secretRef.name': 'seerr-secrets',
      'config.persistence.size': '5Gi',
      'config.persistence.storageClass': configSc,
      'config.persistence.accessModes[0]': 'ReadWriteOnce',
      'service.port': 80,
    },
    healthCheck: podReady(),
  };
}

/** Jellystat — Postgres is Supabase Postgres, not a local DB. */
function jellystatStep(
  ns: string,
  configSc: string,
  tz: string,
  supabaseHost: string,
  dbUserVar: string,
  dbPassVar: string,
  jwtVar: string,
): WaffleStep {
  const pin = ARR_IMAGE_PINS.jellystat;
  return {
    id: 'jellystat',
    name: 'Jellystat Statistics',
    chart: ARR_APP_TEMPLATE_CHART,
    version: ARR_APP_TEMPLATE_VERSION,
    releaseName: 'jellystat',
    namespace: ns,
    createNamespace: false,
    wait: true,
    timeout: '8m',
    // Fail-closed: Supabase DB credentials / JWT secret unset throws before
    // helm runs. POSTGRES_IP/PORT/DB are non-secret and set below.
    keys: {
      POSTGRES_USER: `\${${dbUserVar}}`,
      POSTGRES_PASSWORD: `\${${dbPassVar}}`,
      JWT_SECRET: `\${${jwtVar}}`,
    },
    set: {
      'controllers.main.containers.main.image.repository': pin.repository,
      'controllers.main.containers.main.image.tag': pin.tag,
      'controllers.main.containers.main.env.TZ': tz,
      'controllers.main.containers.main.env.POSTGRES_IP': supabaseHost,
      'controllers.main.containers.main.env.POSTGRES_PORT': 5432,
      'controllers.main.containers.main.env.POSTGRES_DB': 'jellystat',
      'controllers.main.containers.main.envFrom[0].secretRef.name': 'jellystat-secrets',
      'service.main.ports.http.port': 3000,
      'service.main.ports.http.protocol': 'HTTP',
      // Jellystat keeps only backups on disk (/app/backend/backup-data);
      // all state lives in Supabase Postgres.
      'persistence.backup.size': '1Gi',
      'persistence.backup.storageClass': configSc,
      'persistence.backup.accessMode': 'ReadWriteOnce',
      'persistence.backup.advancedMounts.main.main[0].path': '/app/backend/backup-data',
    },
    healthCheck: podReady(),
  };
}
