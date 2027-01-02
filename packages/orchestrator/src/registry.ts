import { listCustomApps } from './scaffold.js';
import { listLocalCharts } from './helm.js';

export type AppCategory =
  | 'DevOps & GitOps'
  | 'Security & Identity'
  | 'Databases & Storage'
  | 'AI, ML & GPU'
  | 'Observability & Monitoring'
  | 'Collaboration & Business'
  | 'Messaging & IoT'
  | 'Networking & Ingress'
  | 'Custom & Local Charts';

export interface AppDefinition {
  id: string;
  name: string;
  category: AppCategory;
  description: string;
  enablerVar: string;
  argoPath?: string;
  initPath?: string;
  subdomain?: string;
  port?: number;
  docsUrl?: string;
  icon?: string; // lucide icon name
  estimatedMemoryMb?: number;
  dependencies?: string[];
  isLocalChart?: boolean;
  chartPath?: string;
  chartVersion?: string;
  appVersion?: string;
}

/**
 * Pinned Argo CD release and matching argo-helm chart version
 * (chart 10.20.9 ships app v3.6.6; bump both together). The shell
 * paths read THIS_ARGOCD_VERSION / THIS_ARGOCD_CHART_VERSION from
 * src/default.env, which carry the same values; these constants
 * are the TS-side mirror for bringup/export. Nothing may float
 * on the `stable` branch or an unpinned chart again.
 */
export const ARGOCD_VERSION = 'v3.6.6';
export const ARGOCD_CHART_VERSION = '10.20.9';

export interface DeploymentPreset {
  id: string;
  name: string;
  description: string;
  estimatedMemoryMb: number;
  apps: string[];
}

export const APP_CATALOG: AppDefinition[] = [
  // DevOps & GitOps
  {
    id: 'argocd',
    name: 'ArgoCD',
    category: 'DevOps & GitOps',
    description: 'Declarative, GitOps continuous delivery tool for Kubernetes',
    enablerVar: 'THIS_ARGOCD_ENABLED',
    argoPath: 'argo/argo-cd',
    subdomain: 'argocd',
    port: 443,
    docsUrl: 'https://argo-cd.readthedocs.io/',
    icon: 'GitBranch',
    estimatedMemoryMb: 512,
    chartVersion: ARGOCD_CHART_VERSION,
    appVersion: ARGOCD_VERSION,
  },
  {
    id: 'flux',
    name: 'FluxCD',
    category: 'DevOps & GitOps',
    description: 'Open and extensible GitOps continuous delivery solution for Kubernetes (Toolkit v2)',
    enablerVar: 'THIS_FLUX_ENABLED',
    argoPath: 'argo/flux',
    subdomain: 'flux',
    port: 443,
    docsUrl: 'https://fluxcd.io/',
    icon: 'GitBranch',
    estimatedMemoryMb: 512,
  },
  {
    id: 'goharbor',
    name: 'Harbor Registry',
    category: 'DevOps & GitOps',
    description: 'Cloud Native repository for storing and scanning container images and Helm charts',
    enablerVar: 'THIS_GOHARBOR_ENABLED',
    argoPath: 'argo/goharbor',
    subdomain: 'harbor',
    port: 443,
    docsUrl: 'https://goharbor.io/docs/',
    icon: 'Container',
    estimatedMemoryMb: 1024,
    dependencies: ['kubegres'],
  },
  {
    id: 'rancher',
    name: 'Rancher',
    category: 'DevOps & GitOps',
    description: 'Complete container management platform for multi-cluster Kubernetes',
    enablerVar: 'THIS_RANCHER_ENABLED',
    argoPath: 'argo/rancher',
    subdomain: 'rancher',
    port: 443,
    docsUrl: 'https://rancher.com/docs/',
    icon: 'LayoutGrid',
    estimatedMemoryMb: 1536,
  },
  {
    id: 'velero',
    name: 'Velero',
    category: 'DevOps & GitOps',
    description: 'Backup and migrate Kubernetes applications and persistent volumes (CSI snapshots via the NFS driver)',
    enablerVar: 'THIS_VELERO_ENABLED',
    argoPath: 'argo/velero',
    docsUrl: 'https://velero.io/docs/',
    icon: 'Archive',
    estimatedMemoryMb: 256,
  },
  {
    id: 'spegel',
    name: 'Spegel',
    category: 'DevOps & GitOps',
    description: 'Stateless peer-to-peer registry mirror for Kubernetes worker nodes',
    enablerVar: 'THIS_SPEGEL_ENABLED',
    argoPath: 'argo/spegel',
    subdomain: 'spegel',
    docsUrl: 'https://spegel.dev/',
    icon: 'Share2',
    estimatedMemoryMb: 128,
  },
  {
    id: 'nextjs-docker',
    name: 'Next.js App',
    category: 'DevOps & GitOps',
    description: 'Containerized Next.js application deployment with cache PVC and ingress',
    enablerVar: 'THIS_NEXTJS_DOCKER_ENABLED',
    argoPath: 'argo/nextjs-docker',
    subdomain: 'nextjsdocker',
    port: 443,
    icon: 'AppWindow',
    estimatedMemoryMb: 256,
  },
  {
    // The Wasm runtime for the wasm studio: its catalog deploys
    // against RuntimeClass `wasmtime-spin-v2`, which is exactly the
    // RuntimeClass SpinKube creates (spin-operator 0.6.1, chart
    // oci://ghcr.io/spinframework/charts/spin-operator). The chart
    // installs no CRDs / executor / RuntimeClass — those come from
    // init/spin-operator (vendored v0.6.1 release assets) and from
    // runtime-class-manager, which owns the RuntimeClass. Requires
    // cert-manager (webhook Certificate/Issuer) first.
    id: 'spin-operator',
    name: 'Spin Operator (SpinKube)',
    category: 'DevOps & GitOps',
    description:
      'SpinKube operator: reconciles SpinApp CRs into Deployments running WebAssembly modules under the wasmtime-spin-v2 RuntimeClass — the runtime the Wasm studio deploys against',
    enablerVar: 'THIS_SPIN_OPERATOR_ENABLED',
    argoPath: 'argo/spin-operator',
    initPath: 'init/spin-operator',
    docsUrl: 'https://www.spinkube.dev/docs/',
    icon: 'Cpu',
    estimatedMemoryMb: 128,
    dependencies: ['certmanager', 'runtime-class-manager'],
  },
  {
    // Installs the containerd-shim-spin Wasm shim onto nodes labelled
    // `spin=true` and creates the `wasmtime-spin-v2` RuntimeClass
    // (runtime-class-manager 0.2.0, Shim CR pinned to shim v0.28.0).
    // Without it the spin-operator chart alone leaves the studio's
    // `supported` check false: no RuntimeClass, no shim on any node.
    // Its init dir also carries the wasmedge-v1 Shim (runwasi
    // containerd-shim-wasmedge v0.6.1), which creates the `wasmedge`
    // RuntimeClass — see the `wasmedge` entry below.
    id: 'runtime-class-manager',
    name: 'Runtime Class Manager (SpinKube)',
    category: 'DevOps & GitOps',
    description:
      'Installs the containerd-shim-spin Wasm shim onto labelled nodes and creates the wasmtime-spin-v2 RuntimeClass the Wasm studio needs',
    enablerVar: 'THIS_RUNTIME_CLASS_MANAGER_ENABLED',
    argoPath: 'argo/runtime-class-manager',
    initPath: 'init/runtime-class-manager',
    docsUrl: 'https://github.com/spinframework/runtime-class-manager',
    icon: 'Layers',
    estimatedMemoryMb: 128,
  },
  {
    // The WasmEdge runtime for the wasm studio: its catalog deploys
    // wasm-auth-filter against RuntimeClass `wasmedge`, which only
    // exists once the wasmedge-v1 Shim is installed (runwasi
    // containerd-shim-wasmedge v0.6.1, sha256-pinned per arch in
    // init/runtime-class-manager/wasmedge-v1-shim.yaml). No separate
    // ArgoCD app: runtime-class-manager is the shared install — its
    // chart + init dir carry both Shims, so this entry has no
    // argoPath and depends on it. The Shim is named `wasmedge-v1`
    // (the binary the runwasi tarball contains) while the
    // RuntimeClass it creates is `wasmedge` (the studio name) with
    // handler `wasmedge-v1` (the containerd runtime name) — see the
    // Shim file's header for the full derivation. It adds no pod of
    // its own (a node-side shim binary), so estimatedMemoryMb is 0.
    id: 'wasmedge',
    name: 'WasmEdge Runtime (runwasi)',
    category: 'DevOps & GitOps',
    description:
      'Installs the runwasi WasmEdge containerd shim onto nodes labelled wasmedge=true and creates the wasmedge RuntimeClass the Wasm studio deploys wasm-auth-filter against',
    enablerVar: 'THIS_WASMEDGE_ENABLED',
    initPath: 'init/runtime-class-manager',
    docsUrl: 'https://wasmedge.org/docs/develop/deploy/cri-runtime/containerd/',
    icon: 'Container',
    estimatedMemoryMb: 0,
    dependencies: ['runtime-class-manager'],
  },

  // Security & Identity
  {
    id: 'bao',
    name: 'OpenBao',
    category: 'Security & Identity',
    description: 'Open source secret management, dynamic credentials, and encryption-as-a-service',
    enablerVar: 'THIS_BAO_ENABLED',
    argoPath: 'argo/bao',
    initPath: 'init/bao',
    subdomain: 'baoui',
    port: 443,
    docsUrl: 'https://openbao.org/docs/',
    icon: 'KeyRound',
    estimatedMemoryMb: 256,
  },
  {
    id: 'freeipa',
    name: 'FreeIPA',
    category: 'Security & Identity',
    description: 'Identity management: LDAP directory, Kerberos, Dogtag CA (spike-gated runtime)',
    enablerVar: 'THIS_FREEIPA_ENABLED',
    argoPath: 'argo/freeipa',
    initPath: 'init/pre-freeipa',
    subdomain: 'ipa',
    port: 443,
    docsUrl: 'https://www.freeipa.org/',
    icon: 'Users',
    estimatedMemoryMb: 4096,
  },
  {
    id: 'certmanager',
    name: 'Cert-Manager & mkcert',
    category: 'Security & Identity',
    description: 'Automated TLS certificate controller using local mkcert CA or Let\'s Encrypt',
    enablerVar: 'THIS_CERTMANAGER_ENABLED',
    initPath: 'init/certmanager-mkcert',
    docsUrl: 'https://cert-manager.io/docs/',
    icon: 'Lock',
    estimatedMemoryMb: 256,
  },

  // Databases & Storage
  {
    id: 'kubegres',
    name: 'Kubegres (PostgreSQL)',
    category: 'Databases & Storage',
    description: 'Kubernetes operator to manage PostgreSQL clusters with replication & failover',
    enablerVar: 'THIS_KUBEGRES_ENABLED',
    initPath: 'init/kubegres',
    docsUrl: 'https://www.kubegres.io/',
    icon: 'Database',
    estimatedMemoryMb: 512,
  },
  {
    id: 'mariadb-operator',
    name: 'MariaDB Operator',
    category: 'Databases & Storage',
    description: 'Kubernetes native operator for managing MariaDB Galera clusters and backups',
    enablerVar: 'THIS_MARIADB_OPERATOR_ENABLED',
    argoPath: 'argo/mariadb-operator',
    subdomain: 'mariadb-operator',
    docsUrl: 'https://mariadb.com/kb/en/mariadb-kubernetes-operator/',
    icon: 'Database',
    estimatedMemoryMb: 384,
  },
  {
    id: 'seaweedfs',
    name: 'SeaweedFS',
    category: 'Databases & Storage',
    description: 'Fast distributed storage system for blobs, objects, files, and data lakes',
    enablerVar: 'THIS_SEAWEEDFS_ENABLED',
    argoPath: 'argo/seaweedFS',
    initPath: 'init/pre-seaweedfs',
    subdomain: 'seaweedfs',
    docsUrl: 'https://github.com/seaweedfs/seaweedfs',
    icon: 'Layers',
    estimatedMemoryMb: 512,
  },
  {
    id: 'openebs',
    name: 'OpenEBS',
    category: 'Databases & Storage',
    description: 'Container Attached Storage providing Local PVs (LVM/ZFS) and ReadWriteMany NFS',
    enablerVar: 'THIS_OPENEBS_ENABLED',
    argoPath: 'argo/openebs',
    initPath: 'init/openebs',
    docsUrl: 'https://openebs.io/docs',
    icon: 'Server',
    estimatedMemoryMb: 512,
  },
  {
    id: 'rook-ceph-operator',
    name: 'Rook Ceph',
    category: 'Databases & Storage',
    description: 'Cloud-native storage orchestrator for distributed Ceph clusters',
    enablerVar: 'THIS_ROOK_CEPH_OPERATOR_ENABLED',
    argoPath: 'argo/rook-ceph-operator',
    initPath: 'init/pre-rook-ceph-operator',
    docsUrl: 'https://rook.io/docs/rook/latest/',
    icon: 'Cpu',
    estimatedMemoryMb: 1024,
  },
  {
    id: 'supabase',
    name: 'Supabase',
    category: 'Databases & Storage',
    description: 'Open source Firebase alternative: Postgres, Auth, Realtime, Instant APIs',
    enablerVar: 'THIS_SUPABASE_ENABLED',
    argoPath: 'argo/supabase',
    initPath: 'init/pre-supabase',
    subdomain: 'supa',
    port: 443,
    docsUrl: 'https://supabase.com/docs',
    icon: 'Zap',
    estimatedMemoryMb: 1024,
    dependencies: ['kubegres'],
  },
  {
    id: 'trino',
    name: 'Trino',
    category: 'Databases & Storage',
    description: 'Fast distributed SQL query engine for big data and lakehouses',
    enablerVar: 'THIS_TRINO_ENABLED',
    argoPath: 'argo/trino',
    subdomain: 'trino',
    docsUrl: 'https://trino.io/docs/current/',
    icon: 'Search',
    estimatedMemoryMb: 1024,
  },

  // Observability & Monitoring
  {
    id: 'kube-prometheus-stack',
    name: 'Prometheus & Grafana',
    category: 'Observability & Monitoring',
    description: 'Full metrics monitoring stack with Prometheus, Grafana, and Alertmanager',
    enablerVar: 'THIS_KUBE_PROMETHEUS_STACK_ENABLED',
    argoPath: 'argo/kube-prometheus-stack',
    subdomain: 'grafana',
    port: 443,
    docsUrl: 'https://prometheus-community.github.io/helm-charts/',
    icon: 'LineChart',
    estimatedMemoryMb: 1536,
  },
  {
    id: 'opensearch',
    name: 'OpenSearch & Dashboards',
    category: 'Observability & Monitoring',
    description: 'Distributed search and analytics suite with real-time visualization dashboards',
    enablerVar: 'THIS_OPENSEARCH_ENABLED',
    argoPath: 'argo/opensearch',
    subdomain: 'opensearch-dashboards',
    port: 443,
    docsUrl: 'https://opensearch.org/docs/latest/',
    icon: 'SearchCode',
    estimatedMemoryMb: 2048,
  },
  {
    id: 'kubeshark',
    name: 'Kubeshark',
    category: 'Observability & Monitoring',
    description: 'Deep network packet inspector and traffic analyzer for Kubernetes (Wireshark for k8s)',
    enablerVar: 'THIS_KUBESHARK_ENABLED',
    argoPath: 'argo/kubeshark',
    subdomain: 'kubeshark',
    port: 443,
    docsUrl: 'https://docs.kubeshark.co/',
    icon: 'Radio',
    estimatedMemoryMb: 512,
  },
  {
    id: 'opentelemetry-operator',
    name: 'OpenTelemetry Operator',
    category: 'Observability & Monitoring',
    description: 'Manages OpenTelemetry Collectors and auto-instrumentation for traces and metrics',
    enablerVar: 'THIS_OPENTELEMETRY_OPERATOR_ENABLED',
    argoPath: 'argo/opentelemetry-operator',
    initPath: 'init/opentelemetry-operator',
    docsUrl: 'https://opentelemetry.io/docs/',
    icon: 'Activity',
    estimatedMemoryMb: 256,
  },
  {
    // No subdomain or port: Tempo has no standalone UI (tempoQuery is
    // off); traces are collected by the OpenTelemetry Collector and
    // queried through Grafana, which carries the Tempo datasource.
    id: 'tempo',
    name: 'Tempo',
    category: 'Observability & Monitoring',
    description: 'Distributed tracing backend; the OpenTelemetry Collector exports traces to it and Grafana queries it',
    enablerVar: 'THIS_TEMPO_ENABLED',
    argoPath: 'argo/tempo',
    docsUrl: 'https://grafana.com/docs/tempo/latest/',
    icon: 'Waypoints',
    estimatedMemoryMb: 256,
  },
  {
    id: 'fluent-bit',
    name: 'Fluent Bit',
    category: 'Observability & Monitoring',
    description: 'Fast, lightweight log processor and forwarder for Kubernetes',
    enablerVar: 'THIS_FLUENT_BIT_ENABLED',
    argoPath: 'argo/fluent-bit',
    docsUrl: 'https://fluentbit.io/documentation/',
    icon: 'FileText',
    estimatedMemoryMb: 128,
  },
  {
    id: 'sloth',
    name: 'Sloth',
    category: 'Observability & Monitoring',
    description: 'Easy, reliable Prometheus Service Level Objectives (SLOs) and error budgets',
    enablerVar: 'THIS_SLOTH_ENABLED',
    argoPath: 'argo/sloth',
    subdomain: 'sloth',
    docsUrl: 'https://sloth.dev/',
    icon: 'Gauge',
    estimatedMemoryMb: 128,
  },
  {
    // No subdomain or port: KEDA has no UI; its operator, metrics API
    // server, and admission webhooks are cluster-internal, and the
    // keda studio reads ScaledObject CRs via kubectl. Installs the
    // scaledobjects.keda.sh CRD the studio gates on.
    id: 'keda',
    name: 'KEDA',
    category: 'Observability & Monitoring',
    description: 'Event-driven autoscaler for Kubernetes workloads (ScaledObjects, scale-to-zero)',
    enablerVar: 'THIS_KEDA_ENABLED',
    argoPath: 'argo/keda',
    docsUrl: 'https://keda.sh/',
    icon: 'Zap',
    estimatedMemoryMb: 512,
  },
  {
    id: 'vigil',
    name: 'Vigil',
    category: 'Observability & Monitoring',
    description: 'Open source status page and infrastructure monitoring service',
    enablerVar: 'THIS_VIGIL_ENABLED',
    argoPath: 'argo/vigil',
    subdomain: 'vigil',
    docsUrl: 'https://github.com/Vigil-SOC/vigil',
    icon: 'BellRing',
    estimatedMemoryMb: 128,
  },

  // Collaboration & Business
  {
    id: 'nextcloud',
    name: 'Nextcloud Hub',
    category: 'Collaboration & Business',
    description: 'Self-hosted productivity platform: file storage, calendar, contacts, and Collabora Office',
    enablerVar: 'THIS_NEXTCLOUD_ENABLED',
    argoPath: 'argo/nextcloud',
    subdomain: 'nextcloud',
    port: 443,
    docsUrl: 'https://docs.nextcloud.com/',
    icon: 'Cloud',
    estimatedMemoryMb: 1024,
    dependencies: ['kubegres', 'openebs'],
  },
  {
    id: 'openproject',
    name: 'OpenProject',
    category: 'Collaboration & Business',
    description: 'Open source project management software for classic, agile, and hybrid workflows',
    enablerVar: 'THIS_OPENPROJECT_ENABLED',
    argoPath: 'argo/openproject',
    subdomain: 'openproject',
    port: 443,
    docsUrl: 'https://www.openproject.org/docs/',
    icon: 'CheckSquare',
    estimatedMemoryMb: 1024,
    dependencies: ['kubegres'],
  },
  {
    id: 'drupal',
    name: 'Drupal CMS',
    category: 'Collaboration & Business',
    description: 'Enterprise open-source content management framework',
    enablerVar: 'THIS_DRUPAL_ENABLED',
    argoPath: 'argo/drupal',
    subdomain: 'drupal',
    port: 443,
    docsUrl: 'https://www.drupal.org/docs',
    icon: 'FileCode',
    estimatedMemoryMb: 512,
    dependencies: ['mariadb-operator'],
  },
  {
    id: 'fossbilling',
    name: 'FOSSBilling',
    category: 'Collaboration & Business',
    description: 'Free and open source hosting management and client billing platform',
    enablerVar: 'THIS_FOSSBILLING_ENABLED',
    argoPath: 'argo/fossbilling',
    initPath: 'init/fossbilling',
    subdomain: 'fossbilling',
    port: 443,
    docsUrl: 'https://fossbilling.org/docs',
    icon: 'CreditCard',
    estimatedMemoryMb: 256,
    dependencies: ['mariadb-operator'],
  },
  {
    id: 'opencti',
    name: 'OpenCTI',
    category: 'Collaboration & Business',
    description: 'Cyber Threat Intelligence knowledge platform for managing cybersecurity threats',
    enablerVar: 'THIS_OPENCTI_ENABLED',
    argoPath: 'argo/opencti',
    initPath: 'init/opencti',
    subdomain: 'opencti',
    port: 443,
    docsUrl: 'https://docs.opencti.io/',
    icon: 'ShieldAlert',
    estimatedMemoryMb: 8192,
    dependencies: ['opensearch', 'seaweedfs'],
  },
  {
    id: 'resourcespace',
    name: 'ResourceSpace',
    category: 'Collaboration & Business',
    description: 'Digital asset management (DAM) platform for enterprise media and branding',
    enablerVar: 'THIS_RESOURCESPACE_ENABLED',
    argoPath: 'argo/resourcespace',
    subdomain: 'resourcespace',
    port: 443,
    docsUrl: 'https://www.resourcespace.com/knowledge-base/',
    icon: 'Image',
    estimatedMemoryMb: 512,
    dependencies: ['mariadb-operator'],
  },
  {
    id: 'kasm',
    name: 'Kasm Workspaces',
    category: 'Collaboration & Business',
    description: 'Browser-based workspace platform streaming containerized desktops and apps',
    enablerVar: 'THIS_KASM_ENABLED',
    argoPath: 'argo/kasm',
    subdomain: 'kasm',
    port: 443,
    docsUrl: 'https://docs.kasm.com/',
    icon: 'AppWindow',
    estimatedMemoryMb: 4096,
  },

  // AI, ML & GPU
  {
    id: 'gpu-operator',
    name: 'NVIDIA GPU Operator',
    category: 'AI, ML & GPU',
    description: 'Automates provisioning of NVIDIA software components on Kubernetes nodes',
    enablerVar: 'THIS_GPU_OPERATOR_ENABLED',
    argoPath: 'argo/gpu-operator',
    initPath: 'init/pre-gpu-operator',
    docsUrl: 'https://docs.nvidia.com/datacenter/cloud-native/gpu-operator/latest/',
    icon: 'Cpu',
    estimatedMemoryMb: 512,
  },
  {
    id: 'cvat',
    name: 'CVAT',
    category: 'AI, ML & GPU',
    description: 'Computer Vision Annotation Tool for images, video, and AI dataset labeling',
    enablerVar: 'THIS_CVAT_ENABLED',
    argoPath: 'argo/cvat',
    subdomain: 'cvat',
    port: 443,
    docsUrl: 'https://opencv.github.io/cvat/docs/',
    icon: 'Video',
    estimatedMemoryMb: 1024,
    dependencies: ['kubegres'],
  },
  {
    id: 'node-feature-discovery',
    name: 'Node Feature Discovery',
    category: 'AI, ML & GPU',
    description: 'Detects hardware features, instruction sets, and accelerators on k8s nodes',
    enablerVar: 'THIS_NODE_FEATURE_DISCOVERY_ENABLED',
    argoPath: 'argo/node-feature-discovery',
    initPath: 'init/pre-node-feature-discovery',
    docsUrl: 'https://kubernetes-sigs.github.io/node-feature-discovery/',
    icon: 'Microchip',
    estimatedMemoryMb: 128,
  },
  {
    id: 'ollama',
    name: 'Ollama (In-Cluster LLM)',
    category: 'AI, ML & GPU',
    description: 'Get up and running with large language models locally inside your Kubernetes cluster',
    enablerVar: 'THIS_OLLAMA_ENABLED',
    argoPath: 'argo/ollama',
    subdomain: 'ollama',
    port: 11434,
    docsUrl: 'https://ollama.com/',
    icon: 'Bot',
    estimatedMemoryMb: 2048,
  },
  {
    id: 'vllm',
    name: 'vLLM Inference Server',
    category: 'AI, ML & GPU',
    description: 'High-throughput and memory-efficient LLM serving engine for Kubernetes clusters',
    enablerVar: 'THIS_VLLM_ENABLED',
    argoPath: 'argo/vllm',
    subdomain: 'vllm',
    port: 8000,
    docsUrl: 'https://docs.vllm.ai/',
    icon: 'Cpu',
    estimatedMemoryMb: 4096,
  },
  {
    id: 'multica',
    name: 'Multica',
    category: 'AI, ML & GPU',
    description: 'AI-native task management where AI agents are first-class assignees; Go API, Next.js UI, and bundled Postgres',
    enablerVar: 'THIS_MULTICA_ENABLED',
    argoPath: 'argo/multica',
    initPath: 'init/pre-multica',
    subdomain: 'multica',
    port: 3000,
    docsUrl: 'https://github.com/multica-ai/multica/blob/main/SELF_HOSTING.md',
    icon: 'Bot',
    estimatedMemoryMb: 1024,
  },
  {
    id: 'paperclip',
    name: 'Paperclip',
    category: 'AI, ML & GPU',
    description: 'Open-source orchestration control plane for zero-human AI agent companies with optional bundled or external Postgres',
    enablerVar: 'THIS_PAPERCLIP_ENABLED',
    argoPath: 'argo/paperclip',
    initPath: 'init/pre-paperclip',
    subdomain: 'paperclip',
    port: 3100,
    docsUrl: 'https://github.com/paperclipai/paperclip',
    icon: 'Bot',
    estimatedMemoryMb: 1024,
  },

  // Messaging & IoT
  {
    id: 'mosquitto',
    name: 'Eclipse Mosquitto (MQTT)',
    category: 'Messaging & IoT',
    description: 'Lightweight publish/subscribe message broker using the MQTT protocol',
    enablerVar: 'THIS_AR80_MOSQUITTO_ENABLED',
    argoPath: 'argo/ar80-mosquitto',
    subdomain: 'ar80-mosquitto',
    docsUrl: 'https://mosquitto.org/documentation/',
    icon: 'RadioTower',
    estimatedMemoryMb: 128,
  },
  {
    id: 'airflow',
    name: 'Apache Airflow',
    category: 'Messaging & IoT',
    description: 'Platform to programmatically author, schedule, and monitor data workflows',
    enablerVar: 'THIS_AIRFLOW_ENABLED',
    argoPath: 'argo/airflow',
    subdomain: 'airflow',
    port: 443,
    docsUrl: 'https://airflow.apache.org/docs/',
    icon: 'Workflow',
    estimatedMemoryMb: 1536,
    dependencies: ['kubegres'],
  },

  // Accounting entries for argo/ dirs that had no catalog row
  // (Batch H catalog reconciliation): every argo/<dir> now maps to
  // exactly one catalog id (aliases: argo-cd=argocd,
  // ar80-mosquitto=mosquitto, seaweedFS=seaweedfs), so /api/system
  // enabled/memory accounting and the full preset cover them.
  {
    id: 'csi-driver-nfs',
    name: 'CSI Driver NFS',
    category: 'Databases & Storage',
    description: 'NFS CSI driver for dynamic provisioning on the Axonwall NFS export',
    enablerVar: 'THIS_CSI_DRIVER_NFS_ENABLED',
    argoPath: 'argo/csi-driver-nfs',
    icon: 'HardDrive',
    estimatedMemoryMb: 128,
  },
  {
    id: 'fluentd',
    name: 'Fluentd',
    category: 'Observability & Monitoring',
    description: 'Fluentd log collector/aggregator',
    enablerVar: 'THIS_FLUENTD_ENABLED',
    argoPath: 'argo/fluentd',
    icon: 'ScrollText',
    estimatedMemoryMb: 256,
  },
  {
    id: 'mariadb-operator-crds',
    name: 'MariaDB Operator CRDs',
    category: 'Databases & Storage',
    description: 'CRDs for the MariaDB operator, installed ahead of the operator',
    enablerVar: 'THIS_MARIADB_OPERATOR_CRDS_ENABLED',
    argoPath: 'argo/mariadb-operator-crds',
    icon: 'Database',
    estimatedMemoryMb: 0,
    dependencies: ['mariadb-operator'],
  },
  {
    id: 'openebs-monitoring',
    name: 'OpenEBS Monitoring',
    category: 'Observability & Monitoring',
    description: 'OpenEBS monitoring stack (metrics for OpenEBS volumes)',
    enablerVar: 'THIS_OPENEBS_MONITORING_ENABLED',
    argoPath: 'argo/openebs-monitoring',
    icon: 'Activity',
    estimatedMemoryMb: 256,
    dependencies: ['openebs'],
  },
  {
    id: 'openebs_arm',
    name: 'OpenEBS (ARM)',
    category: 'Databases & Storage',
    description: 'OpenEBS storage variant for ARM nodes',
    enablerVar: 'THIS_OPENEBS_ARM_ENABLED',
    argoPath: 'argo/openebs_arm',
    icon: 'HardDrive',
    estimatedMemoryMb: 512,
  },
  {
    id: 'openproject_valuefile',
    name: 'OpenProject (values file)',
    category: 'Collaboration & Business',
    description: 'OpenProject variant driven by an external values file',
    enablerVar: 'THIS_OPENPROJECT_VALUEFILE_ENABLED',
    argoPath: 'argo/openproject_valuefile',
    icon: 'KanbanSquare',
    estimatedMemoryMb: 1024,
  },
  {
    id: 'opensearch-dashboards',
    name: 'OpenSearch Dashboards',
    category: 'Observability & Monitoring',
    description: 'OpenSearch Dashboards web UI',
    enablerVar: 'THIS_OPENSEARCH_DASHBOARDS_ENABLED',
    argoPath: 'argo/opensearch-dashboards',
    subdomain: 'opensearch-dashboards',
    port: 443,
    icon: 'LayoutDashboard',
    estimatedMemoryMb: 512,
    dependencies: ['opensearch'],
  },
  {
    id: 'opensearch-operator',
    name: 'OpenSearch Operator',
    category: 'Observability & Monitoring',
    description: 'Kubernetes operator for OpenSearch clusters',
    enablerVar: 'THIS_OPENSEARCH_OPERATOR_ENABLED',
    argoPath: 'argo/opensearch-operator',
    icon: 'Search',
    estimatedMemoryMb: 256,
  },
  {
    id: 'rook-ceph-prod-cluster',
    name: 'Rook Ceph Cluster (prod)',
    category: 'Databases & Storage',
    description: 'Production Rook-Ceph storage cluster',
    enablerVar: 'THIS_ROOK_CEPH_PROD_CLUSTER_ENABLED',
    argoPath: 'argo/rook-ceph-prod-cluster',
    icon: 'Database',
    estimatedMemoryMb: 2048,
    dependencies: ['rook-ceph-operator'],
  },
  {
    id: 'rook-ceph-test-cluster',
    name: 'Rook Ceph Cluster (test)',
    category: 'Databases & Storage',
    description: 'Test Rook-Ceph storage cluster',
    enablerVar: 'THIS_ROOK_CEPH_TEST_CLUSTER_ENABLED',
    argoPath: 'argo/rook-ceph-test-cluster',
    icon: 'Database',
    estimatedMemoryMb: 1024,
    dependencies: ['rook-ceph-operator'],
  },
  {
    id: 'sloth-slos',
    name: 'Sloth SLOs',
    category: 'Observability & Monitoring',
    description: 'SLO definitions consumed by Sloth (git-sourced manifests)',
    enablerVar: 'THIS_SLOTH_SLOS_ENABLED',
    argoPath: 'argo/sloth-slos',
    icon: 'Gauge',
    estimatedMemoryMb: 0,
    dependencies: ['sloth'],
  },
  {
    id: 'traefik',
    name: 'Traefik',
    category: 'Networking & Ingress',
    description: 'Traefik ingress controller',
    enablerVar: 'THIS_TRAEFIK_ENABLED',
    argoPath: 'argo/traefik',
    subdomain: 'traefik',
    port: 443,
    docsUrl: 'https://doc.traefik.io/traefik/',
    icon: 'Network',
    estimatedMemoryMb: 256,
  },
];

export const DEPLOYMENT_PRESETS: DeploymentPreset[] = [
  {
    id: 'minimal',
    name: 'Core / Minimal',
    description: 'ArgoCD + Ingress + Cert-Manager (Ideal for low-resource laptops)',
    estimatedMemoryMb: 1536,
    apps: ['argocd', 'certmanager'],
  },
  {
    id: 'storage',
    name: 'Dev & Storage',
    description: 'Core + PostgreSQL (Kubegres) + SeaweedFS S3 + OpenEBS',
    estimatedMemoryMb: 3584,
    apps: ['argocd', 'certmanager', 'kubegres', 'seaweedfs', 'openebs'],
  },
  {
    id: 'observability',
    name: 'Observability Stack',
    description: 'Core + Prometheus, Grafana, OpenSearch & Dashboards, Sloth, Vigil',
    estimatedMemoryMb: 6144,
    apps: ['argocd', 'certmanager', 'kube-prometheus-stack', 'opensearch', 'sloth', 'vigil'],
  },
  {
    id: 'ai',
    name: 'AI & Machine Learning',
    description: 'Core + CVAT, NVIDIA GPU Operator, Node Feature Discovery, Ollama, vLLM, Multica, Paperclip',
    estimatedMemoryMb: 14336,
    apps: ['argocd', 'certmanager', 'kubegres', 'cvat', 'gpu-operator', 'node-feature-discovery', 'ollama', 'vllm', 'multica', 'paperclip'],
  },
  {
    id: 'collaboration',
    name: 'Productivity & Business',
    description: 'Core + Nextcloud, OpenProject, Drupal CMS',
    estimatedMemoryMb: 6144,
    apps: ['argocd', 'certmanager', 'kubegres', 'openebs', 'nextcloud', 'openproject', 'drupal'],
  },
  {
    id: 'full',
    name: 'Full Suite',
    description: 'All catalog applications and operators (High-memory workstation / 32GB+ RAM)',
    estimatedMemoryMb: 24576,
    apps: APP_CATALOG.map((a) => a.id),
  },
];

/**
 * Returns the combined catalog of built-in applications, custom scaffolded apps,
 * and automatically discovered local Helm charts from the configured charts directory.
 */
export function getCombinedAppCatalog(
  projectRoot: string,
  customChartsDir?: string
): AppDefinition[] {
  // Dynamically import or lazily load to preserve fast startup
  const combined = [...APP_CATALOG];
  const seenIds = new Set(APP_CATALOG.map((a) => a.id));

  // 1. Merge custom apps (.custom_apps.json)
  try {
    const customApps = listCustomApps(projectRoot);
    for (const ca of customApps) {
      if (!seenIds.has(ca.id)) {
        seenIds.add(ca.id);
        combined.push({
          id: ca.id,
          name: ca.name,
          category: ca.category,
          description: ca.description,
          enablerVar: ca.enablerVar,
          subdomain: ca.subdomain,
          port: ca.port,
          icon: 'Layers',
          estimatedMemoryMb: ca.estimatedMemoryMb || 256,
          dependencies: ca.dependencies,
        });
      }
    }
  } catch {
    // Scaffold module not available or empty
  }

  // 2. Merge discovered local Helm charts
  try {
    const localCharts = listLocalCharts(projectRoot, customChartsDir);
    for (const lc of localCharts) {
      if (!seenIds.has(lc.id)) {
        seenIds.add(lc.id);
        combined.push({
          id: lc.id,
          name: lc.name,
          category: 'Custom & Local Charts',
          description: lc.description,
          enablerVar: lc.enablerVar,
          subdomain: lc.id,
          port: 80,
          docsUrl: lc.home,
          icon: lc.icon && lc.icon !== 'Ship' ? lc.icon : 'Ship',
          estimatedMemoryMb: 256,
          isLocalChart: true,
          chartPath: lc.chartPath,
          chartVersion: lc.version,
          appVersion: lc.appVersion,
        });
      }
    }
  } catch {
    // Helm module not available or directory empty
  }

  return combined;
}
