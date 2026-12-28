import type { WafflePipeline, WaffleStage, WaffleStep } from './waffle.js';
import {
  ARR_APP_TEMPLATE_VERSION,
  ARR_DATA_CLAIM_NAME,
  ARR_NAMESPACE,
  ARR_NFS_STORAGE_CLASS,
  ARR_OPENEBs_RWX_STORAGE_CLASS,
  ARR_SEERR_CHART_VERSION,
  ARR_SUPABASE_HOST,
  ARR_SUPABASE_PORT,
  buildArrStackStages,
} from './waffle/arr-stack.js';

/**
 * Shared OpenEBS stage (slice F): every blueprint that needs the
 * openebs-hostpath StorageClass starts with this exact stage; the
 * Supabase blueprints share it via this helper instead of copy-pasting.
 */
function buildOpenEbsStage(): WaffleStage {
  return {
    id: '00-storage-foundation',
    name: 'Distributed Storage Fabric',
    description: 'Deploy OpenEBS Dynamic LocalPV engine for fast NVMe/SSD volume claims.',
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
  };
}

/**
 * Shared Supabase step (slice F): BLUEPRINT_NEXTJS_SUPABASE and the
 * standalone BLUEPRINT_SUPABASE deploy the SAME vendored chart with the
 * SAME image pins, persistence, probes and fail-closed keys: secrets —
 * the only differences are the namespace and, for the standalone
 * blueprint, deployment.db.fullnameOverride. Keeping one construction
 * site means a secret wired for one blueprint can never be missing
 * from the other.
 */
function buildSupabaseStep(options: {
  namespace: string;
  dbFullnameOverride?: string;
}): WaffleStep {
  const { namespace, dbFullnameOverride } = options;
  return {
    id: 'supabase',
    name: 'Supabase PostgreSQL & Auth',
    chart: 'supabase',
    releaseName: 'supabase',
    namespace,
    createNamespace: true,
    wait: true,
    timeout: '8m',
    // Secrets are provisioned from the operator's environment via
    // keys.literals (${THIS_SUPA_*} interpolation is fail-closed:
    // an unset variable or a change_me placeholder aborts the run).
    // They land in one Secret; each chart section points at it via
    // secretRef with secretRefKey remapping, because one Secret
    // cannot hold the same key name (e.g. "password") with different
    // values per section. Never put secret values in set: or values:.
    keys: {
      name: 'supabase-secrets',
      namespace,
      literals: {
        jwtSecret: '${THIS_SUPA_SECRET}',
        jwtAnonKey: '${THIS_SUPA_ANON_KEY}',
        jwtServiceKey: '${THIS_SUPA_SERVICEKEY}',
        dbPassword: '${THIS_SUPA_DB_PASSWORD}',
        dbDatabase: '${THIS_SUPA_DB_DATABASE}',
        smtpUsername: '${THIS_SUPA_SMTP_USERNAME}',
        smtpPassword: '${THIS_SUPA_SMTP_PASSWORD}',
        dashboardUsername: '${THIS_SUPA_DASHBOARD_USERNAME}',
        dashboardPassword: '${THIS_SUPA_DASHBOARD_PASSWORD}',
        analyticsPublicToken: '${THIS_SUPA_ANALYTICS_PUBLIC_TOKEN}',
        analyticsPrivateToken: '${THIS_SUPA_ANALYTICS_PRIVATE_TOKEN}',
        s3KeyId: '${THIS_SUPA_S3_KEY_ID}',
        s3AccessKey: '${THIS_SUPA_S3_ACCESS_KEY}',
        realtimeSecretKeyBase: '${THIS_SUPA_REALTIME_SECRET_KEY_BASE}',
        realtimeDbEncKey: '${THIS_SUPA_REALTIME_DB_ENC_KEY}',
        metaCryptoKey: '${THIS_SUPA_META_CRYPTO_KEY}',
        minioUser: '${THIS_SUPA_MINIO_USER}',
        minioPassword: '${THIS_SUPA_MINIO_PASSWORD}',
        dashboardOpenAiApiKey: '${THIS_SUPA_DASHBOARD_OPENAI_API_KEY}',
      },
    },
    // Values ONLY via set: (the runner never reads values:).
    // Only the db image is pinned (mirroring argo/supabase/argocd.yaml):
    // it holds PostgreSQL 15; the vendored chart default is PG17
    // (17.6.1.136) — adopting PG17 (a data-directory major upgrade)
    // is a separate decision. Every other component uses the
    // vendored chart 0.8.0 default tag as a compat set; the previous
    // overrides pinned them years backwards (studio Mar 2024, kong
    // 2.8.1, auth v2.143.0, ...) against that same chart.
    set: {
      // Standalone blueprint only: pin the DB StatefulSet/Service name
      // to supabase-postgres (see BLUEPRINT_SUPABASE). The Next.js
      // blueprint passes no override and keeps the chart-derived
      // supabase-supabase-db name it has always had.
      ...(dbFullnameOverride
        ? { 'deployment.db.fullnameOverride': dbFullnameOverride }
        : {}),
      'image.db.tag': '15.1.0.147',
      // Analytics and vector are disabled by default in the current
      // chart; the VOW ArgoCD values configure them as running, so
      // enable them to preserve that shape.
      'deployment.analytics.enabled': 'true',
      'deployment.vector.enabled': 'true',
      // Persistence: 8Gi RWO on OpenEBS hostpath for the stateful
      // stores (db per the slice spec; storage/imgproxy per the VOW
      // ArgoCD values). Every other persistence volume gets the same
      // storage class so no PVC pends on a missing default class.
      'persistence.db.enabled': 'true',
      'persistence.db.storageClassName': 'openebs-hostpath',
      'persistence.db.size': '8Gi',
      'persistence.storage.storageClassName': 'openebs-hostpath',
      'persistence.storage.size': '8Gi',
      'persistence.imgproxy.storageClassName': 'openebs-hostpath',
      'persistence.imgproxy.size': '8Gi',
      'persistence.functions.storageClassName': 'openebs-hostpath',
      'persistence.minio.storageClassName': 'openebs-hostpath',
      'persistence.snippets.storageClassName': 'openebs-hostpath',
      'persistence.deno.storageClassName': 'openebs-hostpath',
      'persistence.pgsodium.storageClassName': 'openebs-hostpath',
      // Liveness probes carried from the VOW ArgoCD values, remapped
      // to deployment.<component>.livenessProbe. Studio's health
      // endpoint is /api/platform/profile; /api/profile 404s and
      // CrashLoops the pod (lab-proven 2026-12-16).
      'deployment.db.livenessProbe.exec.command': '{pg_isready,-U,postgres}',
      'deployment.db.livenessProbe.initialDelaySeconds': '3',
      'deployment.studio.livenessProbe.httpGet.path': '/api/platform/profile',
      'deployment.studio.livenessProbe.httpGet.port': '3000',
      'deployment.studio.livenessProbe.initialDelaySeconds': '3',
      'deployment.realtime.livenessProbe.httpGet.path': '/',
      'deployment.realtime.livenessProbe.httpGet.port': '4000',
      'deployment.realtime.livenessProbe.initialDelaySeconds': '3',
      'deployment.storage.livenessProbe.httpGet.path': '/status',
      'deployment.storage.livenessProbe.httpGet.port': '5000',
      'deployment.storage.livenessProbe.initialDelaySeconds': '3',
      'deployment.imgproxy.livenessProbe.exec.command': '{imgproxy,health}',
      'deployment.imgproxy.livenessProbe.initialDelaySeconds': '3',
      'deployment.analytics.livenessProbe.httpGet.path': '/health',
      'deployment.analytics.livenessProbe.httpGet.port': '4000',
      'deployment.analytics.livenessProbe.initialDelaySeconds': '3',
      'deployment.vector.livenessProbe.httpGet.path': '/health',
      'deployment.vector.livenessProbe.httpGet.port': '9001',
      'deployment.vector.livenessProbe.initialDelaySeconds': '3',
      // Vector needs control-plane pod logs at /var/log/pods (VOW
      // ArgoCD values); the chart default mounts are empty.
      'deployment.vector.volumeMounts[0].name': 'pod-logs',
      'deployment.vector.volumeMounts[0].mountPath': '/var/log/pods',
      'deployment.vector.volumes[0].name': 'pod-logs',
      'deployment.vector.volumes[0].hostPath.path': '/var/log/pods',
      // Secret wiring: point each section at the keys-provisioned
      // Secret (see keys above) with per-section key remapping.
      'secret.jwt.secretRef': 'supabase-secrets',
      'secret.jwt.secretRefKey.secret': 'jwtSecret',
      'secret.jwt.secretRefKey.anonKey': 'jwtAnonKey',
      'secret.jwt.secretRefKey.serviceKey': 'jwtServiceKey',
      'secret.db.secretRef': 'supabase-secrets',
      'secret.db.secretRefKey.password': 'dbPassword',
      'secret.db.secretRefKey.database': 'dbDatabase',
      'secret.smtp.secretRef': 'supabase-secrets',
      'secret.smtp.secretRefKey.username': 'smtpUsername',
      'secret.smtp.secretRefKey.password': 'smtpPassword',
      'secret.dashboard.secretRef': 'supabase-secrets',
      'secret.dashboard.secretRefKey.username': 'dashboardUsername',
      'secret.dashboard.secretRefKey.password': 'dashboardPassword',
      // Demo-default hardening: analytics/s3/realtime/meta must not
      // render the vendored chart's published demo secrets, so they
      // point at the same keys-provisioned Secret (fail-closed
      // ${THIS_SUPA_*} interpolation above) instead of chart defaults.
      'secret.analytics.secretRef': 'supabase-secrets',
      'secret.analytics.secretRefKey.publicAccessToken': 'analyticsPublicToken',
      'secret.analytics.secretRefKey.privateAccessToken': 'analyticsPrivateToken',
      'secret.s3.secretRef': 'supabase-secrets',
      'secret.s3.secretRefKey.keyId': 's3KeyId',
      'secret.s3.secretRefKey.accessKey': 's3AccessKey',
      'secret.realtime.secretRef': 'supabase-secrets',
      'secret.realtime.secretRefKey.secretKeyBase': 'realtimeSecretKeyBase',
      'secret.realtime.secretRefKey.dbEncKey': 'realtimeDbEncKey',
      'secret.meta.secretRef': 'supabase-secrets',
      'secret.meta.secretRefKey.cryptoKey': 'metaCryptoKey',
      // Residual demo defaults (slice F): the minio Secret renders
      // even though deployment.minio is disabled, and Studio reads
      // OPENAI_API_KEY from the dashboard Secret via a non-optional
      // secretKeyRef — so both must come from the keys Secret too,
      // never the chart's published demo values. The OpenAI key is
      // only consumed as Studio's OPENAI_API_KEY env: supply a real
      // key to use Studio AI features; any non-empty operator value
      // keeps the pod starting without the demo key.
      'secret.minio.secretRef': 'supabase-secrets',
      'secret.minio.secretRefKey.user': 'minioUser',
      'secret.minio.secretRefKey.password': 'minioPassword',
      'secret.dashboard.secretRefKey.openAiApiKey': 'dashboardOpenAiApiKey',
    },
    healthCheck: {
      type: 'podReady',
      timeout: '5m',
      expectedStatus: 200,
    },
  };
}

/**
 * 1. NextJS Application + Supabase Blueprint
 * Full-stack React / Next.js web application paired with Supabase backend (PostgreSQL 15, GoTrue Auth, REST)
 * backed by OpenEBS dynamic LocalPV storage.
 */
export const BLUEPRINT_NEXTJS_SUPABASE: WafflePipeline = {
  apiVersion: 'waffle.dev/v1',
  kind: 'WafflePipeline',
  metadata: {
    name: 'blueprint-nextjs-supabase',
    version: '1.0.0',
    description: 'Modern Full-Stack Next.js SSR application with self-hosted Supabase Auth, PostgreSQL 15 with pgvector, and OpenEBS LocalPV storage.',
    authors: [
      { name: 'Vigilant Octo Waffle Community' },
    ],
    tags: ['nextjs', 'react', 'supabase', 'postgres', 'openebs', 'fullstack'],
  },
  settings: {
    defaultNamespace: 'nextjs-supabase',
    defaultStorageClass: 'openebs-hostpath',
    defaultClusterIssuer: 'letsencrypt-prod',
    globalTimeout: '15m',
    rollbackOnFailure: true,
  },
  preflight: {
    storage: {
      requireStorageClass: 'openebs-hostpath',
      autoInstallOpenEBS: true,
    },
    ingress: {
      requireController: (process.env.WAFFLE_INGRESS_CONTROLLER === 'nginx' ? 'nginx' : 'traefik'),
    },
  },
  stages: [
    buildOpenEbsStage(),
    {
      id: '10-data-backend',
      name: 'Data & Authentication Engine',
      description: 'Deploy self-hosted Supabase with PostgreSQL 15, pgvector, and Auth REST API.',
      mode: 'series',
      steps: [
        buildSupabaseStep({ namespace: 'nextjs-supabase' }),
      ],
    },
    {
      id: '20-web-application',
      name: 'Next.js Frontend Application',
      description: 'Deploy high-performance Next.js application wired to internal Supabase service.',
      mode: 'series',
      steps: [
        {
          id: 'nextjs-app',
          name: 'Next.js Web Portal',
          chart: 'nextjs-app',
          releaseName: 'nextjs-app',
          namespace: 'nextjs-supabase',
          createNamespace: false,
          wait: true,
          timeout: '6m',
          domain: 'app.example.com',
          set: {
            'env.SUPABASE_URL': 'http://supabase-kong:8000',
            'ingress.enabled': 'true',
            'ingress.host': 'app.example.com',
          },
        },
      ],
    },
  ],
};

/**
 * 2. Python Application + MongoDB Blueprint
 * Python FastAPI/Flask microservice coupled with MongoDB StatefulSet utilizing OpenEBS persistent storage.
 */
export const BLUEPRINT_PYTHON_MONGODB: WafflePipeline = {
  apiVersion: 'waffle.dev/v1',
  kind: 'WafflePipeline',
  metadata: {
    name: 'blueprint-python-mongodb',
    version: '1.0.0',
    description: 'Asynchronous Python FastAPI microservice architecture backed by persistent MongoDB StatefulSet on OpenEBS storage.',
    authors: [
      { name: 'Vigilant Octo Waffle Community' },
    ],
    tags: ['python', 'fastapi', 'mongodb', 'openebs', 'microservice'],
  },
  settings: {
    defaultNamespace: 'python-mongo',
    defaultStorageClass: 'openebs-hostpath',
    defaultClusterIssuer: 'letsencrypt-prod',
    globalTimeout: '15m',
    rollbackOnFailure: true,
  },
  preflight: {
    storage: {
      requireStorageClass: 'openebs-hostpath',
      autoInstallOpenEBS: true,
    },
  },
  stages: [
    {
      id: '00-storage-foundation',
      name: 'Distributed Storage Fabric',
      description: 'Provision OpenEBS Dynamic LocalPV hostpath provisioner.',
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
        },
      ],
    },
    {
      id: '10-document-database',
      name: 'MongoDB Document Datastore',
      description: 'Deploy resilient MongoDB StatefulSet with OpenEBS persistent disk backing.',
      mode: 'series',
      steps: [
        {
          id: 'mongodb',
          name: 'MongoDB StatefulSet',
          chart: 'mongodb',
          releaseName: 'mongodb',
          namespace: 'python-mongo',
          createNamespace: true,
          wait: true,
          timeout: '8m',
          set: {
            'persistence.storageClass': 'openebs-hostpath',
            'persistence.size': '25Gi',
          },
          healthCheck: {
            type: 'podReady',
            timeout: '4m',
            expectedStatus: 200,
          },
        },
      ],
    },
    {
      id: '20-application-service',
      name: 'Python Application Layer',
      description: 'Deploy FastAPI Python application connected to MongoDB cluster.',
      mode: 'series',
      steps: [
        {
          id: 'python-api',
          name: 'FastAPI Backend Service',
          chart: 'python-app',
          releaseName: 'python-api',
          namespace: 'python-mongo',
          createNamespace: false,
          wait: true,
          timeout: '5m',
          domain: 'api.example.com',
          set: {
            'mongodb.uri': 'mongodb://mongodb.python-mongo.svc.cluster.local:27017',
            'ingress.host': 'api.example.com',
          },
        },
      ],
    },
  ],
};

/**
 * 3. Jupyter Notebook + CassandraDB Blueprint
 * Scalable Apache Cassandra NoSQL cluster paired with JupyterLab data science notebook environment.
 */
export const BLUEPRINT_JUPYTER_CASSANDRA: WafflePipeline = {
  apiVersion: 'waffle.dev/v1',
  kind: 'WafflePipeline',
  metadata: {
    name: 'blueprint-jupyter-cassandra',
    version: '1.0.0',
    description: 'High-throughput Apache Cassandra distributed NoSQL ring with interactive JupyterLab workspace for big data analytics.',
    authors: [
      { name: 'Vigilant Octo Waffle Community' },
    ],
    tags: ['jupyter', 'datascience', 'cassandra', 'nosql', 'openebs', 'analytics'],
  },
  settings: {
    defaultNamespace: 'data-analytics',
    defaultStorageClass: 'openebs-hostpath',
    defaultClusterIssuer: 'letsencrypt-prod',
    globalTimeout: '20m',
    rollbackOnFailure: true,
  },
  preflight: {
    storage: {
      requireStorageClass: 'openebs-hostpath',
      autoInstallOpenEBS: true,
    },
  },
  stages: [
    {
      id: '00-storage-foundation',
      name: 'Distributed Storage Fabric',
      description: 'Deploy OpenEBS LocalPV for low-latency Cassandra commit log & SSTable IOPS.',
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
        },
      ],
    },
    {
      id: '10-nosql-database',
      name: 'Cassandra Distributed Cluster',
      description: 'Deploy 3-node Apache Cassandra ring with dedicated volume claims.',
      mode: 'series',
      steps: [
        {
          id: 'cassandra',
          name: 'Apache Cassandra Cluster',
          chart: 'cassandra',
          releaseName: 'cassandra',
          namespace: 'data-analytics',
          createNamespace: true,
          wait: true,
          timeout: '12m',
          set: {
            'persistence.storageClass': 'openebs-hostpath',
            'persistence.size': '50Gi',
            'replicaCount': 3,
          },
        },
      ],
    },
    {
      id: '20-notebook-lab',
      name: 'Jupyter Interactive Environment',
      description: 'Deploy GPU-ready JupyterLab notebook container pre-wired with cassandra-driver.',
      mode: 'series',
      steps: [
        {
          id: 'jupyterlab',
          name: 'JupyterLab Workspace',
          chart: 'jupyter-notebook',
          releaseName: 'jupyterlab',
          namespace: 'data-analytics',
          createNamespace: false,
          wait: true,
          timeout: '6m',
          domain: 'jupyter.example.com',
          set: {
            'cassandra.host': 'cassandra.data-analytics.svc.cluster.local',
            'ingress.host': 'jupyter.example.com',
          },
        },
      ],
    },
  ],
};

/**
 * 4. kCTF Capture The Flag Setup Blueprint
 * Google kCTF sandboxing framework with nsjail isolation, CTFd scoreboard, and challenge infrastructure.
 */
export const BLUEPRINT_KCTF: WafflePipeline = {
  apiVersion: 'waffle.dev/v1',
  kind: 'WafflePipeline',
  metadata: {
    name: 'blueprint-kctf',
    version: '1.0.0',
    description: 'Enterprise Capture The Flag (CTF) tournament stack featuring Google kCTF nsjail kernel sandboxing, CTFd scoreboard, and challenge daemons.',
    authors: [
      { name: 'Vigilant Octo Waffle Community' },
    ],
    tags: ['kctf', 'security', 'ctf', 'sandboxing', 'nsjail', 'ctfd'],
  },
  settings: {
    defaultNamespace: 'kctf-competition',
    defaultStorageClass: 'openebs-hostpath',
    defaultClusterIssuer: 'letsencrypt-prod',
    globalTimeout: '20m',
    rollbackOnFailure: true,
  },
  preflight: {
    storage: {
      requireStorageClass: 'openebs-hostpath',
      autoInstallOpenEBS: true,
    },
  },
  stages: [
    {
      id: '00-storage-foundation',
      name: 'Storage Infrastructure',
      description: 'Deploy OpenEBS LocalPV for challenge uploads and scoreboard database.',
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
        },
      ],
    },
    {
      id: '10-kctf-sandboxing',
      name: 'kCTF Kernel Sandboxing Core',
      description: 'Deploy Google kCTF challenge controller, seccomp/ptrace policies, and nsjail daemons.',
      mode: 'series',
      steps: [
        {
          id: 'kctf-cluster',
          name: 'Google kCTF Infrastructure',
          chart: 'kctf-cluster',
          releaseName: 'kctf-cluster',
          namespace: 'kctf-system',
          createNamespace: true,
          wait: true,
          timeout: '8m',
        },
      ],
    },
    {
      id: '20-ctfd-scoreboard',
      name: 'CTFd Scoreboard & User Portal',
      description: 'Deploy CTFd platform with Redis cache, MariaDB, and flag submission engine.',
      mode: 'series',
      steps: [
        {
          id: 'ctfd',
          name: 'CTFd Scoreboard',
          chart: 'ctfd',
          releaseName: 'ctfd',
          namespace: 'kctf-competition',
          createNamespace: true,
          wait: true,
          timeout: '8m',
          domain: 'ctf.example.com',
          set: {
            'ingress.host': 'ctf.example.com',
            'persistence.storageClass': 'openebs-hostpath',
          },
        },
      ],
    },
    {
      id: '30-challenges-suite',
      name: 'Standard Challenge Suite',
      description: 'Deploy containerized challenge fleet across pwn, reverse engineering, web, and crypto.',
      mode: 'parallel',
      steps: [
        {
          id: 'challenge-pwn',
          name: 'Kernel Pwn Challenges',
          chart: 'ctf-challenge-pwn',
          releaseName: 'pwn-challenges',
          namespace: 'kctf-competition',
          wait: false,
          timeout: '5m',
        },
        {
          id: 'challenge-web',
          name: 'Web Exploitation Challenges',
          chart: 'ctf-challenge-web',
          releaseName: 'web-challenges',
          namespace: 'kctf-competition',
          wait: false,
          timeout: '5m',
        },
      ],
    },
  ],
};

/**
 * 5. Zero-Trust Storage Blueprint
 * SeaweedFS S3 object storage with Vault/Keycloak identity brokering and strict Kubernetes NetworkPolicies.
 */
export const BLUEPRINT_ZERO_TRUST_STORAGE: WafflePipeline = {
  apiVersion: 'waffle.dev/v1',
  kind: 'WafflePipeline',
  metadata: {
    name: 'blueprint-zero-trust-storage',
    version: '1.0.0',
    description: 'Zero-Trust object and block storage fabric with SeaweedFS distributed S3, HashiCorp Vault secrets brokering, and strict mTLS NetworkPolicies.',
    authors: [
      { name: 'Vigilant Octo Waffle Community' },
    ],
    tags: ['zero-trust', 'seaweedfs', 's3', 'vault', 'netpol', 'security', 'openebs'],
  },
  settings: {
    defaultNamespace: 'zero-trust-storage',
    defaultStorageClass: 'openebs-hostpath',
    defaultClusterIssuer: 'letsencrypt-prod',
    globalTimeout: '20m',
    rollbackOnFailure: true,
  },
  preflight: {
    storage: {
      requireStorageClass: 'openebs-hostpath',
      autoInstallOpenEBS: true,
    },
  },
  stages: [
    {
      id: '00-storage-foundation',
      name: 'Distributed Storage Fabric',
      description: 'Install OpenEBS Dynamic LocalPV for persistent S3 filer and volume daemon disks.',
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
        },
      ],
    },
    {
      id: '10-distributed-s3',
      name: 'SeaweedFS Encrypted S3 Engine',
      description: 'Deploy SeaweedFS master, volume, and filer daemons with at-rest encryption.',
      mode: 'series',
      steps: [
        {
          id: 'seaweedfs',
          name: 'SeaweedFS Distributed S3 Store',
          chart: 'seaweedfs',
          releaseName: 'seaweedfs',
          namespace: 'zero-trust-storage',
          createNamespace: true,
          wait: true,
          timeout: '8m',
          set: {
            'persistence.storageClass': 'openebs-hostpath',
            'persistence.size': '50Gi',
          },
        },
      ],
    },
    {
      id: '20-secrets-broker',
      name: 'Vault Zero-Trust Identity Broker',
      description: 'Deploy HashiCorp Vault for dynamic token-based bucket access and certificate signing.',
      mode: 'series',
      steps: [
        {
          id: 'vault',
          name: 'HashiCorp Vault Secret Engine',
          chart: 'vault',
          releaseName: 'vault',
          namespace: 'zero-trust-storage',
          createNamespace: false,
          wait: true,
          timeout: '6m',
          domain: 'vault.example.com',
          set: {
            'server.dataStorage.storageClass': 'openebs-hostpath',
            'server.dataStorage.size': '10Gi',
          },
        },
      ],
    },
    {
      id: '30-network-isolation',
      name: 'Zero-Trust NetworkPolicies',
      description: 'Enforce default-deny ingress and strict mTLS authorization rules across storage workloads.',
      mode: 'series',
      steps: [
        {
          id: 'storage-netpols',
          name: 'Strict Network Isolation Policies',
          chart: 'network-policies',
          releaseName: 'storage-isolation',
          namespace: 'zero-trust-storage',
          createNamespace: false,
          wait: true,
          timeout: '4m',
        },
      ],
    },
  ],
};

/**
 * 6. Home Lab Setup Blueprint
 * KitchenOwl + Jellyfin + HomeAssistant + Nextcloud + OpenProject + Frigate NVR
 */
export const BLUEPRINT_HOMELAB: WafflePipeline = {
  apiVersion: 'waffle.dev/v1',
  kind: 'WafflePipeline',
  metadata: {
    name: 'blueprint-homelab',
    version: '1.0.0',
    description: 'Ultimate Home Lab & Smart Home stack bundling HomeAssistant, Jellyfin Media, Frigate AI NVR, Nextcloud, KitchenOwl, and OpenProject on OpenEBS storage.',
    authors: [
      { name: 'Vigilant Octo Waffle Community' },
    ],
    tags: ['homelab', 'homeassistant', 'jellyfin', 'frigate', 'nextcloud', 'kitchenowl', 'openproject', 'openebs'],
  },
  settings: {
    defaultNamespace: 'homelab',
    defaultStorageClass: 'openebs-hostpath',
    defaultClusterIssuer: 'letsencrypt-prod',
    globalTimeout: '30m',
    rollbackOnFailure: false,
  },
  preflight: {
    storage: {
      requireStorageClass: 'openebs-hostpath',
      autoInstallOpenEBS: true,
    },
  },
  stages: [
    {
      id: '00-storage-foundation',
      name: 'High-Performance Local Storage',
      description: 'Provision OpenEBS Dynamic LocalPV for high-throughput NVR video streams and media libraries.',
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
        },
      ],
    },
    {
      id: '10-message-bus',
      name: 'IoT Event Bus & State Cache',
      description: 'Deploy Mosquitto MQTT broker and Redis for instant sensor telemetry and device state.',
      mode: 'parallel',
      steps: [
        {
          id: 'mosquitto',
          name: 'Eclipse Mosquitto MQTT',
          chart: 'mosquitto',
          releaseName: 'mosquitto',
          namespace: 'homelab',
          createNamespace: true,
          wait: true,
          timeout: '5m',
        },
        {
          id: 'redis',
          name: 'Redis Cache',
          chart: 'redis',
          releaseName: 'homelab-redis',
          namespace: 'homelab',
          createNamespace: true,
          wait: true,
          timeout: '5m',
          set: {
            'persistence.storageClass': 'openebs-hostpath',
          },
        },
      ],
    },
    {
      id: '20-home-automation',
      name: 'Home Automation Core',
      description: 'Deploy Home Assistant Core with device gateway drivers and zigbee integration.',
      mode: 'series',
      steps: [
        {
          id: 'homeassistant',
          name: 'Home Assistant Core',
          chart: 'homeassistant',
          releaseName: 'homeassistant',
          namespace: 'homelab',
          createNamespace: false,
          wait: true,
          timeout: '8m',
          domain: 'home.example.com',
          set: {
            'persistence.storageClass': 'openebs-hostpath',
            'persistence.size': '20Gi',
            'ingress.host': 'home.example.com',
          },
        },
      ],
    },
    {
      id: '30-media-and-vision',
      name: 'Media Server & AI Vision NVR',
      description: 'Deploy Jellyfin 4K transcoding media server and Frigate NVR with real-time AI object detection.',
      mode: 'parallel',
      steps: [
        {
          id: 'jellyfin',
          name: 'Jellyfin Media Server',
          chart: 'jellyfin',
          releaseName: 'jellyfin',
          namespace: 'homelab',
          wait: true,
          timeout: '8m',
          domain: 'media.example.com',
          set: {
            'persistence.storageClass': 'openebs-hostpath',
            'persistence.size': '100Gi',
            'ingress.host': 'media.example.com',
          },
        },
        {
          id: 'frigate',
          name: 'Frigate AI NVR Camera System',
          chart: 'frigate',
          releaseName: 'frigate',
          namespace: 'homelab',
          wait: true,
          timeout: '8m',
          domain: 'nvr.example.com',
          set: {
            'persistence.storageClass': 'openebs-hostpath',
            'persistence.size': '100Gi',
            'ingress.host': 'nvr.example.com',
          },
        },
      ],
    },
    {
      id: '40-productivity-suite',
      name: 'Productivity & Meal Management Suite',
      description: 'Deploy Nextcloud file cloud, OpenProject project management, and KitchenOwl smart recipe planner.',
      mode: 'parallel',
      steps: [
        {
          id: 'nextcloud',
          name: 'Nextcloud Hub',
          chart: 'nextcloud',
          releaseName: 'nextcloud',
          namespace: 'homelab',
          wait: true,
          timeout: '10m',
          domain: 'cloud.example.com',
          set: {
            'persistence.storageClass': 'openebs-hostpath',
            'persistence.size': '50Gi',
            'ingress.host': 'cloud.example.com',
          },
        },
        {
          id: 'openproject',
          name: 'OpenProject Collaboration',
          chart: 'openproject',
          releaseName: 'openproject',
          namespace: 'homelab',
          wait: true,
          timeout: '10m',
          domain: 'projects.example.com',
          set: {
            'persistence.storageClass': 'openebs-hostpath',
            'ingress.host': 'projects.example.com',
          },
        },
        {
          id: 'kitchenowl',
          name: 'KitchenOwl Smart Grocery & Meal Planner',
          chart: 'kitchenowl',
          releaseName: 'kitchenowl',
          namespace: 'homelab',
          wait: true,
          timeout: '6m',
          domain: 'kitchen.example.com',
          set: {
            'persistence.storageClass': 'openebs-hostpath',
            'ingress.host': 'kitchen.example.com',
          },
        },
      ],
    },
  ],
};

/**
 * 7. *arr Media Stack — Axonwall NFS variant (slice B)
 * Prowlarr + Sonarr + Radarr + Lidarr + Bazarr + qBittorrent/gluetun +
 * Jellyfin + Seerr + Jellystat + Recyclarr, sharing ONE /data tree on the
 * Axonwall NFS export. Stages come from the shared helper in
 * waffle/arr-stack.ts (slice C reuses it for the OpenEBS RWX variant).
 *
 * PREREQUISITES — the blueprint fails closed on these, but NOT all at preflight:
 * - Standalone Supabase blueprint FIRST (blueprint-supabase: release
 *   supabase in namespace supabase, DB Service supabase-postgres via
 *   deployment.db.fullnameOverride). Seerr and Jellystat connect to
 *   Supabase Postgres at supabase-postgres.supabase.svc.cluster.local:5432, and the
 *   operator must CREATE DATABASE seerr / CREATE DATABASE jellystat there
 *   before running this blueprint (both apps create tables, never the DB).
 *   Missing DB credentials (THIS_SUPA_DB_USERNAME / THIS_SUPA_DB_PASSWORD /
 *   JELLYSTAT_JWT_SECRET) throw in the runner before any helm call; a
 *   wholly absent Supabase only fails at app start (helm --wait). There is
 *   no cross-blueprint dependsOn or preflight for this in the schema.
 * - The `nfs-csi` StorageClass must exist and point at the Axonwall NFS
 *   export. The server/export are operator-supplied parameters of that
 *   StorageClass (argo/csi-driver-nfs/argocd.yaml), NOT blueprint values —
 *   this repo currently points nfs-csi at the in-cluster nfs-server, which
 *   is NOT Axonwall; re-point it before running this blueprint. Absence of
 *   the class is asserted by the Prowlarr step's storageClass healthCheck.
 * - WG_CONF (full wg.conf contents) and RECYCLARR_YML (full recyclarr.yml)
 *   must be set in the operator environment: unset = hard failure, never a
 *   silent no-VPN / no-config deploy.
 *
 * CHART VERSIONS — pinned: app-template 5.3.0, seerr-chart 3.11.1. Each
 * step carries `version:` and the runner passes it to helm as `--version`
 * (helm rejects :tag in OCI refs, and a bare OCI ref would float to the
 * highest semver tag — app-template already resolves to 5.4.0 unpinned).
 * Every `set:` key was validated against the real 5.3.0 / 3.11.1 values
 * schemas with `helm template`.
 *
 * vpn:none escape (manual): remove the gluetun container and the `keys:`
 * entry from the qbittorrent step. Authelia is a separate blueprint, not
 * part of this stack.
 */
export const BLUEPRINT_ARR_STACK_NFS: WafflePipeline = {
  apiVersion: 'waffle.dev/v1',
  kind: 'WafflePipeline',
  metadata: {
    name: 'blueprint-arr-stack-nfs',
    version: '1.0.0',
    description:
      `Full *arr media stack (Prowlarr, Sonarr, Radarr, Lidarr, Bazarr, qBittorrent+gluetun, Jellyfin, Seerr, Jellystat, Recyclarr) sharing one /data tree on the Axonwall NFS export (StorageClass ${ARR_NFS_STORAGE_CLASS}, claim ${ARR_DATA_CLAIM_NAME}). ` +
      'Requires the standalone Supabase blueprint (blueprint-supabase) first (Seerr/Jellystat use Supabase Postgres at ' +
      `${ARR_SUPABASE_HOST}:${ARR_SUPABASE_PORT}; CREATE DATABASE seerr/jellystat first). ` +
      `Pinned charts: app-template ${ARR_APP_TEMPLATE_VERSION}, seerr-chart ${ARR_SEERR_CHART_VERSION} (step version, passed to helm as --version). ` +
      'WG_CONF and RECYCLARR_YML must be set; unset = hard failure.',
    authors: [
      { name: 'Vigilant Octo Waffle Community' },
    ],
    tags: ['arr', 'sonarr', 'radarr', 'lidarr', 'prowlarr', 'bazarr', 'qbittorrent', 'gluetun', 'jellyfin', 'seerr', 'jellystat', 'recyclarr', 'nfs', 'homelab', 'media'],
  },
  settings: {
    defaultNamespace: ARR_NAMESPACE,
    defaultStorageClass: 'openebs-hostpath',
    defaultClusterIssuer: 'letsencrypt-prod',
    globalTimeout: '30m',
    rollbackOnFailure: true,
  },
  preflight: {
    storage: {
      // The class the shared /data tree requires. The runner only acts on
      // the 'openebs' substring (kept alive via settings.defaultStorageClass
      // above); nfs-csi existence is asserted by the Prowlarr step's
      // storageClass healthCheck. No schema field exists for the Axonwall
      // server/export — those live on the StorageClass itself.
      requireStorageClass: ARR_NFS_STORAGE_CLASS,
      autoInstallOpenEBS: true,
    },
  },
  stages: buildArrStackStages({ variant: 'nfs', dataStorageClass: ARR_NFS_STORAGE_CLASS }),
};

/**
 * 8. *arr Media Stack — OpenEBS RWX variant (slice C)
 * Same apps, stages and image pins as the Axonwall NFS variant (slice B):
 * Prowlarr + Sonarr + Radarr + Lidarr + Bazarr + qBittorrent/gluetun +
 * Jellyfin + Seerr + Jellystat + Recyclarr, sharing ONE /data tree. The
 * ONLY difference is the backing of the shared /data tree.
 *
 * STORAGECLASS DETERMINATION (grounded in the repo, not invented): there is
 * NO separate OpenEBS RWX StorageClass in this repo. The single NFS/RWX
 * class is `nfs-csi` (argo/csi-driver-nfs/argocd.yaml), and it ALREADY
 * points at the in-cluster NFS server (`server:
 * nfs-server.nfs-server.svc.cluster.local`, `share: /`). Slice C therefore
 * REUSES `nfs-csi` (ARR_OPENEBs_RWX_STORAGE_CLASS === 'nfs-csi') with its
 * in-cluster backing, where slice B re-points the same class at Axonwall.
 * The in-cluster server is init/openebs-nfs (Deployment `nfs-server` in
 * namespace `nfs-server`, itsthenetwork/nfs-server-alpine, Service
 * nfs-server:2049), backed by a PVC on ${THIS_NFS_STORAGECLASS} (default:
 * OpenEBS hostpath LocalPV) — so /data ultimately lives on local disk
 * behind one NFS hop. Single point of failure: if the nfs-server pod or
 * its node dies, every media app loses /data at once (unlike Axonwall
 * NFS, which survives a single k3s node loss).
 *
 * PREREQUISITES — read before running; the schema cannot express all of
 * this, so part of it is operator action, not blueprint enforcement:
 * - Set THIS_OPENEBS_INSTALL_NFS=true AND THIS_OPENEBS_NFS_DISK_SIZE to
 *   >= the shared /data size (500Gi) BEFORE provisioning the NFS server.
 *   The disk size defaults to 2Gi (src/default.env); a 500Gi /data PVC on
 *   a 2Gi share fills up under the media tree (the NFS CSI provisioner
 *   does not enforce the share's real capacity at bind time).
 * - Provision the NFS server through the OpenEBS provisioning path
 *   (storage.ts deployOpenEbs with installNfs, or `src/k3s_storage.sh
 *   install --engine openebs` / src/openebs.sh), which applies
 *   init/openebs-nfs. The waffle schema has NO manifest-apply step type
 *   and NO installNfs field, and the runner never calls deployOpenEbs —
 *   stage 00 CANNOT provision the server itself. It only installs/verifies
 *   OpenEBS and asserts the `nfs-csi` class exists (Prowlarr step
 *   storageClass healthCheck). If the nfs-server Deployment is absent, the
 *   /data PVC stays Pending and the run fails at helm --wait, not at
 *   preflight — verify with `kubectl get deploy -n nfs-server` and
 *   `kubectl get sc nfs-csi` before running.
 * - Standalone Supabase blueprint (blueprint-supabase) FIRST, CREATE
 *   DATABASE seerr/jellystat, WG_CONF and
 *   RECYCLARR_YML set — same as slice B (see its comment above). Chart
 *   versions, vpn:none escape and Authelia notes also carry over unchanged.
 */
export const BLUEPRINT_ARR_STACK_OPENebs_RWX: WafflePipeline = {
  apiVersion: 'waffle.dev/v1',
  kind: 'WafflePipeline',
  metadata: {
    name: 'blueprint-arr-stack-openebs-rwx',
    version: '1.0.0',
    description:
      `Full *arr media stack (Prowlarr, Sonarr, Radarr, Lidarr, Bazarr, qBittorrent+gluetun, Jellyfin, Seerr, Jellystat, Recyclarr) sharing one /data tree on the in-cluster NFS server via StorageClass ${ARR_OPENEBs_RWX_STORAGE_CLASS} (claim ${ARR_DATA_CLAIM_NAME}). ` +
      'PREREQUISITE: set THIS_OPENEBS_INSTALL_NFS=true and THIS_OPENEBS_NFS_DISK_SIZE >= 500Gi and provision the in-cluster NFS server (init/openebs-nfs) BEFORE running — stage 00 cannot provision it (no manifest-apply step in the schema). ' +
      'Requires the standalone Supabase blueprint (blueprint-supabase) first (Seerr/Jellystat use Supabase Postgres at ' +
      `${ARR_SUPABASE_HOST}:${ARR_SUPABASE_PORT}; CREATE DATABASE seerr/jellystat first). ` +
      `Pinned charts: app-template ${ARR_APP_TEMPLATE_VERSION}, seerr-chart ${ARR_SEERR_CHART_VERSION} (step version, passed to helm as --version). ` +
      'WG_CONF and RECYCLARR_YML must be set; unset = hard failure.',
    authors: [
      { name: 'Vigilant Octo Waffle Community' },
    ],
    tags: ['arr', 'sonarr', 'radarr', 'lidarr', 'prowlarr', 'bazarr', 'qbittorrent', 'gluetun', 'jellyfin', 'seerr', 'jellystat', 'recyclarr', 'nfs', 'openebs', 'homelab', 'media'],
  },
  settings: {
    defaultNamespace: ARR_NAMESPACE,
    defaultStorageClass: 'openebs-hostpath',
    defaultClusterIssuer: 'letsencrypt-prod',
    globalTimeout: '30m',
    rollbackOnFailure: true,
  },
  preflight: {
    storage: {
      // Same class as slice B — the repo has exactly one NFS/RWX class.
      // The runner only acts on the 'openebs' substring (kept alive via
      // settings.defaultStorageClass above); nfs-csi existence is asserted
      // by the Prowlarr step's storageClass healthCheck. There is no schema
      // field for the in-cluster NFS server itself — see the comment above.
      requireStorageClass: ARR_OPENEBs_RWX_STORAGE_CLASS,
      autoInstallOpenEBS: true,
    },
  },
  stages: buildArrStackStages({ variant: 'openebs-rwx', dataStorageClass: ARR_OPENEBs_RWX_STORAGE_CLASS }),
};

/**
 * 9. Authelia SSO / 2FA Blueprint (Slice D — standalone, optional)
 * Single-sign-on portal + second factor in front of the *arr stack (ForwardAuth /
 * AuthRequest via ingress-nginx) and OpenID Connect IdP for Jellyfin's SSO plugin.
 * Official chart authelia 0.11.23 (app 4.39.24), vendored in charts/authelia/.
 *
 * CHART PIN: the official OCI ref oci://ghcr.io/authelia/chartrepo/authelia exists
 * (verified 2026-12-10: helm pull --version 0.11.23 OK, digest
 * sha256:052e83b4a10ed50680e75843fddc81dbd36e06a07aefe0bd1a9f7ac2c3332cd1).
 * The vendored copy remains the pin (pinned by content, so the step carries
 * no `version:`); re-vendor to upgrade. Switching to the OCI ref plus a
 * step `version: 0.11.23` is possible now that the runner passes
 * `--version`, but is a separate change.
 *
 * ORDERING: standalone optional blueprint — run AFTER the *arr waffle and AFTER the
 * standalone Supabase blueprint (blueprint-supabase, namespace supabase, DB
 * Service supabase-postgres). There is no dependsOn across blueprints, so
 * ordering is the operator's job; this blueprint does NOT create the
 * Supabase database.
 *
 * PREREQUISITE (operator, before running): blueprint-supabase must already be
 * deployed, and the operator must create the database + role on Supabase Postgres.
 * The repo has NO per-app-DB mechanism for Supabase: src/supabase.sh only runs
 * GoTrue compat migrations, and src/mkdb.sh targets the repo's own per-app postgres
 * pods (THIS_NAME-postgres-1-0 + a db-admin-pass Secret), not supabase-postgres-0.
 * Run this once (same kubectl-exec-as-postgres pattern as ensure_supabase_compat):
 *   kubectl exec -i -n supabase supabase-postgres-0 -- psql -U postgres -d postgres \
 *     -c "CREATE DATABASE authelia;" \
 *     -c "CREATE USER authelia WITH PASSWORD '<AUTHELIA_POSTGRES_PASSWORD>';" \
 *     -c "GRANT ALL PRIVILEGES ON DATABASE authelia TO authelia;" \
 *     -c "GRANT USAGE, CREATE ON SCHEMA public TO authelia;"
 * Authelia creates its own tables on first start; the password must match
 * AUTHELIA_POSTGRES_PASSWORD below.
 *
 * SECRETS (all via pipeline keys: literals ${...} — fail-closed: a missing variable
 * aborts the run naming the variable. fromEnv is NOT used: it silently stores an
 * empty string when unset. No secret value appears in this file or in any YAML):
 *   AUTHELIA_POSTGRES_PASSWORD — role password, must match the CREATE USER above.
 *   AUTHELIA_SESSION_ENCRYPTION_KEY — session cookie encryption (openssl rand -hex 64).
 *   AUTHELIA_STORAGE_ENCRYPTION_KEY — storage encryption (openssl rand -hex 64).
 *   AUTHELIA_OIDC_HMAC_SECRET — OIDC HMAC secret (openssl rand -hex 64).
 *   AUTHELIA_RESET_PASSWORD_JWT_SECRET — reset-password JWT HMAC secret (openssl rand -hex 64).
 *   AUTHELIA_OIDC_JWKS_PRIVATE_KEY_PEM — full PEM of an RSA >=2048-bit private key
 *     (RS256 signing key; openssl genrsa 4096, or: authelia crypto generate rsa).
 *   AUTHELIA_OIDC_CLIENT_JELLYFIN_SECRET — Jellyfin OIDC client secret, as it must
 *     appear in Authelia config: "$plaintext$<random>" or a "$pbkdf2-sha512$..."
 *     digest from: authelia crypto hash generate pbkdf2 --password '<secret>'.
 *   AUTHELIA_USERS_FILE — full contents of users_database.yml (users: {name:
 *     {displayname, password: <argon2 hash>, email, groups: [admins]}}). Generate a
 *     hash with: authelia crypto hash generate argon2 --password '<password>'.
 *     The first user must be in group admins.
 *   MULTI-LINE LIMIT: AUTHELIA_OIDC_JWKS_PRIVATE_KEY_PEM and AUTHELIA_USERS_FILE
 *     MUST be exported in the operator's shell environment. The waffle
 *     .env/.env.production loader splits on newlines and cannot carry multi-line
 *     values (a PEM or YAML file pasted into .env is silently truncated).
 *
 * BOOTSTRAP: after the first deploy, the first user signs in at
 * https://auth.<AUTHELIA_DOMAIN> and registers TOTP in the portal (QR code; no email
 * needed). The filesystem notifier covers the flows that need email (password
 * reset / identity validation) by writing them to /config/notification.txt in the
 * pod — read it with: kubectl exec -n authelia deploy/authelia -- cat
 * /config/notification.txt. No SMTP server is configured.
 * SESSIONS: in-memory only (no Redis configured); a pod restart logs all users out.
 *
 * INTEGRATION CONTRACT for the *arr blueprints (slice B/C owns those — this
 * blueprint does NOT edit them):
 *   - Authelia Service (ClusterIP, port 80 -> 9091): authelia.authelia.svc.cluster.local.
 *     Portal: https://auth.<AUTHELIA_DOMAIN> (ingress class nginx; host derived
 *     from the session-cookie subdomain + domain). AUTHELIA_DOMAIN (the real
 *     parent domain, e.g. home.arpa) MUST be set in the operator environment:
 *     the runner interpolates ${AUTHELIA_DOMAIN} in this step's set: values
 *     fail-closed — unset, empty, change_me, or example.com aborts the run
 *     before any helm call, including in dry-run. All protected apps MUST
 *     share this parent domain or the session cookie is never sent.
 *   - ingress-nginx protection (official Authelia docs): nginx auth_request uses the
 *     AuthRequest endpoint, NOT ForwardAuth (ForwardAuth is for Traefik/Caddy).
 *     Apply these annotations to each protected *arr Ingress, NEVER to the Authelia
 *     Ingress itself:
 *       nginx.ingress.kubernetes.io/auth-method: 'GET'
 *       nginx.ingress.kubernetes.io/auth-url: 'http://authelia.authelia.svc.cluster.local/api/authz/auth-request'
 *       nginx.ingress.kubernetes.io/auth-signin: 'https://auth.<AUTHELIA_DOMAIN>?rm=$request_method'
 *       nginx.ingress.kubernetes.io/auth-response-headers: 'Remote-User,Remote-Name,Remote-Groups,Remote-Email'
 *     Both /api/authz/auth-request and /api/authz/forward-auth are enabled here.
 *   - Access control in this blueprint: default_policy deny; bypass
 *     auth.<AUTHELIA_DOMAIN>; two_factor *.<AUTHELIA_DOMAIN>. API-only / machine clients that cannot do a browser
 *     login must be exempted by the operator (one_factor/bypass rule or separate
 *     host) — out of scope here.
 *   - OIDC IdP for Jellyfin: issuer https://auth.<AUTHELIA_DOMAIN>; client_id
 *     jellyfin; client_secret from AUTHELIA_OIDC_CLIENT_JELLYFIN_SECRET;
 *     redirect_uri https://media.<AUTHELIA_DOMAIN>/sso/OID/redirect/authelia
 *     (the Jellyfin SSO plugin provider name must be exactly "authelia");
 *     scopes openid profile email groups; token_endpoint_auth_method
 *     client_secret_post; authorization_policy two_factor. The Jellyfin side
 *     (SSO plugin install + provider named "authelia" + host
 *     media.<AUTHELIA_DOMAIN>) is the *arr blueprint's job. Note: upstream
 *     9p4/jellyfin-plugin-sso was archived by its owner on 2026-05-12; this OIDC
 *     client works with the plugin or its forks.
 *
 * UNVERIFIED — LOCALHOST COOKIE DOMAIN: Authelia session cookies need a real HTTPS
 * hostname. Whether they work on the localhost-only + mkcert setup is UNPROVEN —
 * do not assume it works; verify live on the cluster (portal login, ForwardAuth /
 * auth-request on a protected *arr, and the Jellyfin OIDC flow are all UNVERIFIED
 * until a live run proves them).
 *
 * CHART NOTES (grounded in charts/authelia/values.yaml + templates/):
 *   - Chart default pod.kind is DaemonSet; this blueprint pins Deployment, replicas 1.
 *   - Secrets reach Authelia as files under /secrets/authelia-secrets/ (the chart's
 *     secret_name mechanism + secret.additionalSecrets mount); the chart's own
 *     generated Secret renders empty because every secret_name is set here.
 *   - The users file is a directory mount (Secret authelia-users -> /config-users,
 *     file.watch=true) so Secret updates propagate; a subPath file mount would NOT
 *     propagate updates. /config is re-added as a 100Mi emptyDir because adding any
 *     pod.extraVolumes disables the chart's built-in /config emptyDir, and the
 *     filesystem notifier needs a writable /config/notification.txt.
 *   - No PVC: all Authelia state lives in Supabase Postgres.
 */
export const BLUEPRINT_AUTHELIA: WafflePipeline = {
  apiVersion: 'waffle.dev/v1',
  kind: 'WafflePipeline',
  metadata: {
    name: 'blueprint-authelia',
    version: '1.0.0',
    description: 'Optional standalone Authelia 4.39.24 SSO / 2FA portal (official chart 0.11.23, vendored in charts/authelia/): ForwardAuth/AuthRequest protection for the *arrs via ingress-nginx plus an OIDC IdP for Jellyfin. Runs AFTER the *arr waffle and AFTER the Supabase blueprint (no cross-blueprint dependsOn — ordering is the operator\'s job). Postgres storage on Supabase Postgres; file users with argon2 hashes; all secrets via keys:; AUTHELIA_DOMAIN (real parent domain for the session cookie, portal host, access-control rules and Jellyfin OIDC redirect) must be set — interpolation is fail-closed, example.com is rejected. UNVERIFIED: whether Authelia session cookies work on the localhost-only + mkcert setup — live login, ForwardAuth and OIDC flows are unproven until a live cluster run.',
    authors: [
      { name: 'Vigilant Octo Waffle Community' },
    ],
    tags: ['authelia', 'sso', 'oidc', '2fa', 'forwardauth', 'auth-request', 'security', 'openebs'],
  },
  settings: {
    defaultNamespace: 'authelia',
    defaultStorageClass: 'openebs-hostpath',
    defaultClusterIssuer: 'letsencrypt-prod',
    globalTimeout: '15m',
    rollbackOnFailure: true,
  },
  preflight: {
    storage: {
      requireStorageClass: 'openebs-hostpath',
      autoInstallOpenEBS: true,
    },
    ingress: {
      requireController: (process.env.WAFFLE_INGRESS_CONTROLLER === 'nginx' ? 'nginx' : 'traefik'),
    },
  },
  keys: {
    secrets: [
      {
        name: 'authelia-secrets',
        namespace: 'authelia',
        literals: {
          // Key names are the chart's secret file paths (see
          // charts/authelia/templates/_secrets.tpl): each is mounted at
          // /secrets/authelia-secrets/<key> and referenced by Authelia via a
          // *_FILE env var or a {{ secret "<path>" }} config filter.
          'storage.postgres.password.txt': '${AUTHELIA_POSTGRES_PASSWORD}',
          'session.encryption.key': '${AUTHELIA_SESSION_ENCRYPTION_KEY}',
          'storage.encryption.key': '${AUTHELIA_STORAGE_ENCRYPTION_KEY}',
          'identity_providers.oidc.hmac.key': '${AUTHELIA_OIDC_HMAC_SECRET}',
          'identity_validation.reset_password.jwt.hmac.key': '${AUTHELIA_RESET_PASSWORD_JWT_SECRET}',
          'oidc.jwks.RS256.pem': '${AUTHELIA_OIDC_JWKS_PRIVATE_KEY_PEM}',
          'oidc.client.jellyfin.value': '${AUTHELIA_OIDC_CLIENT_JELLYFIN_SECRET}',
        },
      },
      {
        name: 'authelia-users',
        namespace: 'authelia',
        literals: {
          // Full users_database.yml contents (multi-line: shell env only, never .env).
          'users_database.yml': '${AUTHELIA_USERS_FILE}',
        },
      },
    ],
  },
  stages: [
    {
      id: '10-authelia',
      name: 'Authelia SSO / 2FA Portal',
      description: 'Deploy Authelia (Deployment, replicas 1) with Postgres storage on Supabase, file users, filesystem notifier, AuthRequest + ForwardAuth endpoints, and a Jellyfin OIDC client. Prerequisite: Supabase blueprint deployed AND the authelia database + role created by the operator (see blueprint description).',
      mode: 'series',
      steps: [
        {
          id: 'authelia',
          name: 'Authelia SSO Portal',
          chart: 'authelia',
          releaseName: 'authelia',
          namespace: 'authelia',
          createNamespace: true,
          wait: true,
          timeout: '8m',
          healthCheck: {
            type: 'podReady',
            timeout: '5m',
            expectedStatus: 200,
          },
          set: {
            // Deployment, not the chart's DaemonSet default.
            'pod.kind': 'Deployment',
            // Session cookie: portal at https://auth.<AUTHELIA_DOMAIN>; the
            // Ingress host is auto-derived from these cookies by the chart.
            // ${AUTHELIA_DOMAIN} is interpolated by the runner from the
            // operator environment, fail-closed (unset / change_me /
            // example.com aborts before any helm call — see
            // waffle/secrets.ts interpolateEnvRefs). It is the ONLY
            // non-secret ${...} allowed outside keys: in a blueprint.
            'configMap.session.cookies[0].subdomain': 'auth',
            'configMap.session.cookies[0].domain': '${AUTHELIA_DOMAIN}',
            'configMap.session.cookies[0].default_redirection_url': 'https://auth.${AUTHELIA_DOMAIN}',
            // File users (argon2id, Authelia's recommended parameters).
            'configMap.authentication_backend.file.enabled': true,
            'configMap.authentication_backend.file.path': '/config-users/users_database.yml',
            'configMap.authentication_backend.file.watch': true,
            'configMap.authentication_backend.file.password.algorithm': 'argon2',
            'configMap.authentication_backend.file.password.argon2.variant': 'argon2id',
            'configMap.authentication_backend.file.password.argon2.iterations': 3,
            'configMap.authentication_backend.file.password.argon2.memory': 65536,
            'configMap.authentication_backend.file.password.argon2.parallelism': 4,
            'configMap.authentication_backend.file.password.argon2.key_length': 32,
            'configMap.authentication_backend.file.password.argon2.salt_length': 16,
            // Access control: portal bypasses auth; everything else two-factor.
            'configMap.access_control.default_policy': 'deny',
            'configMap.access_control.rules[0].domain': 'auth.${AUTHELIA_DOMAIN}',
            'configMap.access_control.rules[0].policy': 'bypass',
            'configMap.access_control.rules[1].domain': '*.${AUTHELIA_DOMAIN}',
            'configMap.access_control.rules[1].policy': 'two_factor',
            // Postgres storage on Supabase (database + role are an operator
            // prerequisite — see blueprint description).
            'configMap.storage.postgres.enabled': true,
            'configMap.storage.postgres.address': 'tcp://supabase-postgres.supabase.svc.cluster.local:5432',
            'configMap.storage.postgres.timeout': '5 seconds',
            'configMap.storage.postgres.database': 'authelia',
            'configMap.storage.postgres.schema': 'public',
            'configMap.storage.postgres.username': 'authelia',
            'configMap.storage.postgres.password.secret_name': 'authelia-secrets',
            // All chart secrets point at the waffle-provisioned Secret so the
            // chart generates none of them (its Secret renders empty).
            'configMap.storage.encryption_key.secret_name': 'authelia-secrets',
            'configMap.session.encryption_key.secret_name': 'authelia-secrets',
            'configMap.identity_validation.reset_password.secret.secret_name': 'authelia-secrets',
            // OIDC IdP + Jellyfin client (provider name in Jellyfin must be "authelia").
            'configMap.identity_providers.oidc.enabled': true,
            'configMap.identity_providers.oidc.hmac_secret.secret_name': 'authelia-secrets',
            'configMap.identity_providers.oidc.jwks[0].key_id': 'authelia',
            'configMap.identity_providers.oidc.jwks[0].algorithm': 'RS256',
            'configMap.identity_providers.oidc.jwks[0].use': 'sig',
            'configMap.identity_providers.oidc.jwks[0].key.path': '/secrets/authelia-secrets/oidc.jwks.RS256.pem',
            'configMap.identity_providers.oidc.clients[0].client_id': 'jellyfin',
            'configMap.identity_providers.oidc.clients[0].client_name': 'Jellyfin',
            'configMap.identity_providers.oidc.clients[0].client_secret.path': '/secrets/authelia-secrets/oidc.client.jellyfin.value',
            'configMap.identity_providers.oidc.clients[0].redirect_uris[0]': 'https://media.${AUTHELIA_DOMAIN}/sso/OID/redirect/authelia',
            'configMap.identity_providers.oidc.clients[0].scopes[0]': 'openid',
            'configMap.identity_providers.oidc.clients[0].scopes[1]': 'profile',
            'configMap.identity_providers.oidc.clients[0].scopes[2]': 'email',
            'configMap.identity_providers.oidc.clients[0].scopes[3]': 'groups',
            'configMap.identity_providers.oidc.clients[0].token_endpoint_auth_method': 'client_secret_post',
            'configMap.identity_providers.oidc.clients[0].authorization_policy': 'two_factor',
            // Filesystem notifier (no SMTP): notifications land in /config/notification.txt.
            'configMap.notifier.filesystem.enabled': true,
            'configMap.notifier.filesystem.filename': '/config/notification.txt',
            // Authz endpoints: AuthRequest for ingress-nginx, ForwardAuth for Traefik/Caddy.
            'configMap.server.endpoints.automatic_authz_implementations[0]': 'AuthRequest',
            'configMap.server.endpoints.automatic_authz_implementations[1]': 'ForwardAuth',
            // Ingress (nginx class; host auth.<AUTHELIA_DOMAIN> auto-derived from the cookie).
            'ingress.enabled': true,
            'ingress.className': 'nginx',
            // Mount the waffle-provisioned authelia-secrets Secret at /secrets/authelia-secrets.
            'secret.additionalSecrets.authelia-secrets.path': 'authelia-secrets',
            // Volumes: re-add writable /config (any extraVolumes disables the
            // chart's built-in /config emptyDir) + users Secret as a directory
            // mount so updates propagate (subPath would not).
            'pod.extraVolumes[0].name': 'authelia-config',
            'pod.extraVolumes[0].emptyDir.sizeLimit': '100Mi',
            'pod.extraVolumes[1].name': 'users',
            'pod.extraVolumes[1].secret.secretName': 'authelia-users',
            'pod.extraVolumeMounts[0].name': 'authelia-config',
            'pod.extraVolumeMounts[0].mountPath': '/config',
            'pod.extraVolumeMounts[1].name': 'users',
            'pod.extraVolumeMounts[1].mountPath': '/config-users',
            'pod.extraVolumeMounts[1].readOnly': true,
          },
        },
      ],
    },
  ],
};


/**
 * 10. Standalone Supabase Blueprint (slice F)
 * Full self-hosted Supabase as its OWN blueprint — the deployment the
 * *arr and Authelia blueprints consume. Release `supabase` in namespace
 * `supabase`, with deployment.db.fullnameOverride: supabase-postgres so
 * the DB Service is `supabase-postgres` and its pod is
 * `supabase-postgres-0` — exactly the
 * supabase-postgres.supabase.svc.cluster.local:5432 the *arr stack
 * (ARR_SUPABASE_HOST) and Authelia hardcode. Without the override the
 * chart would name it supabase-supabase-db (as in
 * BLUEPRINT_NEXTJS_SUPABASE, which keeps that name and its
 * nextjs-supabase namespace unchanged).
 *
 * ORDERING: run this FIRST, then CREATE DATABASE seerr / jellystat /
 * authelia (+ the authelia role), then the *arr blueprint, then
 * Authelia. There is no cross-blueprint dependsOn — ordering and the
 * database creation are the operator's job (docs/ARR_STACK_RUNBOOK.md).
 * All secrets come from the same fail-closed keys: wiring as the
 * Next.js blueprint (shared buildSupabaseStep helper); the
 * THIS_SUPA_* variables must be set or the run aborts naming them.
 */
export const BLUEPRINT_SUPABASE: WafflePipeline = {
  apiVersion: 'waffle.dev/v1',
  kind: 'WafflePipeline',
  metadata: {
    name: 'blueprint-supabase',
    version: '1.0.0',
    description: 'Standalone self-hosted Supabase (PostgreSQL 15 with pgvector, GoTrue Auth, PostgREST, Studio) on OpenEBS LocalPV, deployed as release supabase in namespace supabase with the DB Service pinned to supabase-postgres (pod supabase-postgres-0) so the *arr and Authelia blueprints can consume it at supabase-postgres.supabase.svc.cluster.local:5432. Run this BEFORE the *arr/Authelia blueprints and CREATE DATABASE seerr/jellystat/authelia first — there is no cross-blueprint dependsOn. All secrets via fail-closed keys: (THIS_SUPA_*).',
    authors: [
      { name: 'Vigilant Octo Waffle Community' },
    ],
    tags: ['supabase', 'postgres', 'openebs', 'database', 'auth'],
  },
  settings: {
    defaultNamespace: 'supabase',
    defaultStorageClass: 'openebs-hostpath',
    defaultClusterIssuer: 'letsencrypt-prod',
    globalTimeout: '15m',
    rollbackOnFailure: true,
  },
  preflight: {
    storage: {
      requireStorageClass: 'openebs-hostpath',
      autoInstallOpenEBS: true,
    },
    ingress: {
      requireController: (process.env.WAFFLE_INGRESS_CONTROLLER === 'nginx' ? 'nginx' : 'traefik'),
    },
  },
  stages: [
    buildOpenEbsStage(),
    {
      id: '10-data-backend',
      name: 'Data & Authentication Engine',
      description: 'Deploy self-hosted Supabase with PostgreSQL 15, pgvector, and Auth REST API. DB Service supabase-postgres in namespace supabase (deployment.db.fullnameOverride) for the *arr/Authelia consumers.',
      mode: 'series',
      steps: [
        buildSupabaseStep({ namespace: 'supabase', dbFullnameOverride: 'supabase-postgres' }),
      ],
    },
  ],
};

/**
 * Built-in open-source blueprints catalog
 */
export const BUILTIN_BLUEPRINTS: WafflePipeline[] = [
  BLUEPRINT_NEXTJS_SUPABASE,
  BLUEPRINT_PYTHON_MONGODB,
  BLUEPRINT_JUPYTER_CASSANDRA,
  BLUEPRINT_KCTF,
  BLUEPRINT_ZERO_TRUST_STORAGE,
  BLUEPRINT_HOMELAB,
  BLUEPRINT_ARR_STACK_NFS,
  BLUEPRINT_ARR_STACK_OPENebs_RWX,
  BLUEPRINT_AUTHELIA,
  BLUEPRINT_SUPABASE,
];

/**
 * Returns all built-in community blueprints
 */
export function getBuiltinBlueprints(): WafflePipeline[] {
  return BUILTIN_BLUEPRINTS;
}

/**
 * Finds a built-in blueprint by its unique pipeline name
 */
export function getBlueprintById(id: string): WafflePipeline | undefined {
  return BUILTIN_BLUEPRINTS.find(
    (b) => b.metadata.name === id || b.metadata.name.replace('blueprint-', '') === id
  );
}
