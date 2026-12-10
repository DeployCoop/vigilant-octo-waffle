import type { WafflePipeline } from './waffle.js';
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
      requireController: 'nginx',
    },
  },
  stages: [
    {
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
    },
    {
      id: '10-data-backend',
      name: 'Data & Authentication Engine',
      description: 'Deploy self-hosted Supabase with PostgreSQL 15, pgvector, and Auth REST API.',
      mode: 'series',
      steps: [
        {
          id: 'supabase',
          name: 'Supabase PostgreSQL & Auth',
          chart: 'supabase',
          releaseName: 'supabase',
          namespace: 'nextjs-supabase',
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
            namespace: 'nextjs-supabase',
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
            },
          },
          // Values ONLY via set: (the runner never reads values:).
          // Image pins are carried from argo/supabase/argocd.yaml and
          // remapped onto the current chart schema (image.<component>.tag;
          // the old per-component <component>.image.tag paths no longer
          // exist and Helm silently ignores them). The db pin holds
          // PostgreSQL 15; the vendored chart default is PG17
          // (17.6.1.136) — adopting PG17 is a separate decision.
          set: {
            'image.db.tag': '15.1.0.147',
            'image.auth.tag': 'v2.143.0',
            'image.rest.tag': 'v12.0.1',
            'image.realtime.tag': 'v2.27.5',
            'image.meta.tag': 'v0.80.0',
            'image.storage.tag': 'v0.46.4',
            'image.imgproxy.tag': 'v3.8.0',
            'image.kong.tag': '2.8.1',
            'image.analytics.tag': '1.4.0',
            'image.vector.tag': '0.34.0-alpine',
            'image.functions.tag': 'v1.41.2',
            'image.studio.tag': '20240326-5e5586d',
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
            // to deployment.<component>.livenessProbe.
            'deployment.db.livenessProbe.exec.command': '{pg_isready,-U,postgres}',
            'deployment.db.livenessProbe.initialDelaySeconds': '3',
            'deployment.studio.livenessProbe.httpGet.path': '/api/profile',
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
          },
          healthCheck: {
            type: 'podReady',
            timeout: '5m',
            expectedStatus: 200,
          },
        },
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
 * - Supabase blueprint FIRST. Seerr and Jellystat connect to Supabase
 *   Postgres at supabase-postgres.supabase.svc.cluster.local:5432, and the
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
 * CHART VERSIONS — intended: app-template 5.3.0, seerr-chart 3.11.1. The
 * runner cannot pass --version to helm and helm rejects :tag in OCI refs,
 * so a bare OCI ref resolves to the highest semver tag (app-template
 * already resolves to 5.4.0, not 5.3.0). Every `set:` key was validated
 * against the real 5.3.0 / 3.11.1 values schemas with `helm template`;
 * enforcing the versions at deploy time needs a runner `version` field or
 * vendored charts.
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
      'Requires the Supabase blueprint first (Seerr/Jellystat use Supabase Postgres at ' +
      `${ARR_SUPABASE_HOST}:${ARR_SUPABASE_PORT}; CREATE DATABASE seerr/jellystat first). ` +
      `Intended charts: app-template ${ARR_APP_TEMPLATE_VERSION}, seerr-chart ${ARR_SEERR_CHART_VERSION} (see version caveat). ` +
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
 * - Supabase blueprint FIRST, CREATE DATABASE seerr/jellystat, WG_CONF and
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
      'Requires the Supabase blueprint first (Seerr/Jellystat use Supabase Postgres at ' +
      `${ARR_SUPABASE_HOST}:${ARR_SUPABASE_PORT}; CREATE DATABASE seerr/jellystat first). ` +
      `Intended charts: app-template ${ARR_APP_TEMPLATE_VERSION}, seerr-chart ${ARR_SEERR_CHART_VERSION} (see version caveat). ` +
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
