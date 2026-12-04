/**
 * Shared minimal rewind stub for tests that only need "a snapshot
 * exists" (e.g. the C4 contract test). The full configurable stub
 * lives in rewind.test.ts; this helper is deliberately minimal.
 *
 * One ArgoCD application (`nextcloud`) with two history entries; the
 * newer entry (id 1) is the app's current revision. The snapshot's
 * manifests declare one Deployment at replicas 1; live runs it at
 * replicas 3, so comparing the newer snapshot yields one MODIFIED
 * delta. No test asserts on fabricated values: every expected number
 * comes from this fixture and the stubbed live state.
 */
import type { RewindDeps } from '../rewind.js';
import type { ClusterTelemetry } from '../k8s.js';
import type { CommandWaitResult } from '../executor.js';

const MANIFESTS_YAML = `apiVersion: apps/v1
kind: Deployment
metadata:
  name: nextcloud
  namespace: nextcloud
spec:
  replicas: 1
  template:
    spec:
      containers:
        - name: nextcloud
          image: nextcloud:27.1-apache
`;

const LIVE_DEPLOYMENT = {
  apiVersion: 'apps/v1',
  kind: 'Deployment',
  metadata: {
    name: 'nextcloud',
    namespace: 'nextcloud',
    uid: 'live-uid',
    resourceVersion: '99',
    creationTimestamp: '2026-11-20T00:00:00Z',
  },
  spec: {
    replicas: 3,
    template: {
      spec: {
        containers: [{ name: 'nextcloud', image: 'nextcloud:27.1-apache' }],
      },
    },
  },
  status: { replicas: 3 },
};

function result(code: number, stdout = '', stderr = ''): CommandWaitResult {
  return { code, status: code === 0 ? 'completed' : 'failed', logs: [], stdout, stderr, taskId: 'test' };
}

export function stubRewindDeps(): { deps: RewindDeps; syncCalls: { appName: string; revision: string }[] } {
  const syncCalls: { appName: string; revision: string }[] = [];
  const deps: RewindDeps = {
    k8sClient: {
      getTelemetry: async (): Promise<ClusterTelemetry> => ({
        isConnected: true,
        context: 'test-context',
        detectedPlatform: 'k3d',
        detectedClusterName: 'test-cluster',
        nodeCount: 1,
        podCount: 2,
        namespaceCount: 1,
        ingressCount: 0,
        nodes: [],
        namespaces: ['nextcloud'],
        ingresses: [],
        k8sVersion: 'v1.31.2',
        cpuCapacityCores: 8,
        memoryCapacityGb: 16,
        server: 'https://127.0.0.1:6443',
      }),
      getArgoApplications: async () => ({
        installed: true,
        applications: [
          {
            name: 'nextcloud',
            namespace: 'argocd',
            healthStatus: 'Healthy' as const,
            syncStatus: 'Synced' as const,
            revision: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
            targetPath: 'manifests/nextcloud',
            destinationNamespace: 'nextcloud',
          },
        ],
      }),
    },
    getAppHistory: async () => ({
      entries: [
        {
          id: 0,
          revision: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          deployedAt: '2026-11-20T10:00:00.000Z',
        },
        {
          id: 1,
          revision: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
          deployedAt: '2026-11-20T12:00:00.000Z',
        },
      ],
      resourceCount: 1,
      healthyPercent: 100,
      currentRevision: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    }),
    getAppManifests: async () => MANIFESTS_YAML,
    getAppSyncResult: async () => ({ resyncedCount: 1 }),
    syncApp: async (appName, revision) => {
      syncCalls.push({ appName, revision });
      return { code: 0 };
    },
    runCommand: async (command, args) => {
      if (command === 'kubectl' && args[0] === 'get' && args[1] === 'deployment') {
        return result(0, JSON.stringify(LIVE_DEPLOYMENT));
      }
      if (command === 'kubectl' && args[0] === 'get' && args[1] === 'all') {
        return result(0, JSON.stringify({ items: [LIVE_DEPLOYMENT] }));
      }
      throw new Error(`unexpected stubbed command: ${command} ${args.join(' ')}`);
    },
  };
  return { deps, syncCalls };
}
