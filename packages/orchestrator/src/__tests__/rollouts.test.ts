/**
 * Argo Rollouts tests (Phase 2).
 *
 * The old mutations always returned success (in-memory weight + swallowed
 * kubectl failures). These tests pin the fail-closed contract: a mutation
 * that cannot be verified by re-read throws, a missing workload throws,
 * a non-Rollout target rejects promote/abort, and a cluster failure is
 * ClusterUnavailableError. The fake kubectl is a stateful mini-cluster:
 * objects exist or not, pause/resume flip spec.paused, abort degrades
 * the phase — so verification is tested against real state transitions,
 * not canned strings.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  abortRollout,
  getRolloutTarget,
  pauseRollout,
  promoteRollout,
  resumeRollout,
  setCanaryWeight,
  listRollouts,
  type RolloutsDeps,
} from '../rollouts.js';
import { ClusterUnavailableError } from '../errors.js';
import type { CommandWaitResult } from '../executor.js';
import { must } from './helpers.js';

function okResult(stdout = ''): CommandWaitResult {
  return { code: 0, status: 'completed', logs: [], stdout, stderr: '', taskId: 'test-ok' };
}

function failResult(stderr: string): CommandWaitResult {
  return { code: 1, status: 'failed', logs: [], stdout: '', stderr, taskId: 'test-fail' };
}

interface FakeObject {
  spec: Record<string, unknown>;
  status: Record<string, unknown>;
  metadata: Record<string, unknown>;
}

function makeObject(spec: Record<string, unknown> = {}, status: Record<string, unknown> = {}): FakeObject {
  return { spec: { ...spec }, status: { ...status }, metadata: { annotations: {} } };
}

/**
 * Stateful fake kubectl. Objects are keyed `${kind}/${namespace}/${name}`.
 * `get` returns the object as JSON or a NotFound error; `rollout
 * pause|resume` and `argo rollouts pause|resume|promote|abort` mutate
 * state the way the real commands do; `annotate service` sets the
 * annotation. Anything else fails loudly so a test never passes on an
 * unhandled call.
 */
class FakeKubectl {
  readonly calls: string[][] = [];
  readonly objects = new Map<string, FakeObject>();
  /** When set, every kubectl call fails with this stderr. */
  failAllWith: string | null = null;

  private key(kind: string, namespace: string, name: string): string {
    return `${kind}/${namespace}/${name}`;
  }

  set(kind: string, namespace: string, name: string, obj: FakeObject): void {
    this.objects.set(this.key(kind, namespace, name), obj);
  }

  get(kind: string, namespace: string, name: string): FakeObject | undefined {
    return this.objects.get(this.key(kind, namespace, name));
  }

  async run(_command: string, args: string[]): Promise<CommandWaitResult> {
    this.calls.push(args);
    if (this.failAllWith !== null) return failResult(this.failAllWith);

    if (args[0] === 'get') {
      const kind = args[1] ?? '';
      const name = args[2] ?? '';
      const ns = args[args.indexOf('-n') + 1] ?? '';
      const obj = this.get(kind, ns, name);
      if (!obj) {
        return failResult(
          `Error from server (NotFound): ${kind} "${name}" not found`
        );
      }
      return okResult(
        JSON.stringify({ metadata: { name, namespace: ns, ...obj.metadata }, spec: obj.spec, status: obj.status })
      );
    }

    if (args[0] === 'rollout' && (args[1] === 'pause' || args[1] === 'resume')) {
      const [kind = '', name = ''] = (args[2] ?? '').split('/');
      const ns = args[args.indexOf('-n') + 1] ?? '';
      const obj = this.get(kind, ns, name);
      if (!obj) return failResult(`Error from server (NotFound): ${kind} "${name}" not found`);
      obj.spec.paused = args[1] === 'pause';
      return okResult(`${kind}/${name} ${args[1]}d`);
    }

    if (args[0] === 'argo' && args[1] === 'rollouts') {
      const action = args[2];
      const name = args[3] ?? '';
      const ns = args[args.indexOf('-n') + 1] ?? '';
      const obj = this.get('rollout', ns, name);
      if (!obj) return failResult(`Error from server (NotFound): rollouts.argoproj.io "${name}" not found`);
      if (action === 'pause') obj.spec.paused = true;
      if (action === 'resume') obj.spec.paused = false;
      if (action === 'abort') {
        obj.status.phase = 'Degraded';
        (obj.status.canary as Record<string, unknown>).weights = { canary: 0 };
      }
      if (action === 'promote') {
        obj.status.currentStepIndex = (obj.status.currentStepIndex as number) + 1;
      }
      return okResult(`rollout/${name} ${action}d`);
    }

    if (args[0] === 'annotate' && args[1] === 'service') {
      const name = args[2] ?? '';
      const ns = args[args.indexOf('-n') + 1] ?? '';
      const obj = this.get('service', ns, name);
      if (!obj) return failResult(`Error from server (NotFound): services "${name}" not found`);
      const annotation = args.find((a) => a.startsWith('traefik.ingress.kubernetes.io/service.weights:'));
      if (!annotation) return failResult('annotate: no weights annotation in argv');
      const [key = '', value] = annotation.split(': ', 2);
      (obj.metadata.annotations as Record<string, string>)[key] = (value ?? '').replace(/^"|"$/g, '');
      return okResult(`service/${name} annotated`);
    }

    throw new Error(`FakeKubectl: unhandled args ${args.join(' ')}`);
  }
}

function depsFor(fake: FakeKubectl, extra: Partial<RolloutsDeps> = {}): RolloutsDeps {
  return {
    probeCluster: async () => true,
    run: (cmd, args) => fake.run(cmd, args),
    sleep: async () => {},
    projectRoot: '/tmp/fake-root',
    ...extra,
  };
}

describe('getRolloutTarget', () => {
  it('resolves a Rollout CR with its paused state, phase, weight and step', async () => {
    const fake = new FakeKubectl();
    fake.set(
      'rollout',
      'argocd',
      'myapp',
      makeObject(
        { paused: true },
        { phase: 'Paused', canary: { weights: { canary: 30 } }, currentStepIndex: 2 }
      )
    );
    const target = await getRolloutTarget('myapp', 'argocd', depsFor(fake));
    assert.ok(target);
    assert.equal(target.kind, 'rollout');
    assert.equal(target.paused, true);
    assert.equal(target.phase, 'Paused');
    assert.equal(target.canaryWeight, 30);
    assert.equal(target.currentStepIndex, 2);
  });

  it('falls through to a Deployment when no Rollout CR exists', async () => {
    const fake = new FakeKubectl();
    fake.set('deployment', 'traefik', 'traefik', makeObject({ paused: false }));
    const target = await getRolloutTarget('traefik', 'traefik', depsFor(fake));
    assert.ok(target);
    assert.equal(target.kind, 'deployment');
    assert.equal(target.paused, false);
    assert.equal(target.canaryWeight, null);
    // Two gets: rollout (NotFound) then deployment (found).
    assert.deepEqual(
      fake.calls.map((c) => c.slice(0, 3)),
      [
        ['get', 'rollout', 'traefik'],
        ['get', 'deployment', 'traefik'],
      ]
    );
  });

  it('returns null when no workload with that name exists', async () => {
    const fake = new FakeKubectl();
    assert.equal(await getRolloutTarget('ghost', 'default', depsFor(fake)), null);
  });

  it('throws ClusterUnavailableError on a connection failure', async () => {
    const fake = new FakeKubectl();
    fake.failAllWith = 'The connection to the server localhost:8080 was refused';
    await assert.rejects(getRolloutTarget('x', 'default', depsFor(fake)), ClusterUnavailableError);
  });

  it('throws ClusterUnavailableError when the cluster is down', async () => {
    const fake = new FakeKubectl();
    await assert.rejects(
      getRolloutTarget('x', 'default', depsFor(fake, { probeCluster: async () => false })),
      ClusterUnavailableError
    );
  });
});

describe('pauseRollout / resumeRollout', () => {
  it('pauses a Deployment with kubectl rollout pause and verifies by re-read', async () => {
    const fake = new FakeKubectl();
    fake.set('deployment', 'keycloak', 'keycloak', makeObject({ paused: false }));
    const result = await pauseRollout('keycloak', 'keycloak', depsFor(fake));
    assert.equal(result.success, true);
    assert.equal(result.paused, true);
    assert.equal(result.kind, 'deployment');
    assert.match(result.message, /verified by re-read/);
    assert.equal(fake.get('deployment', 'keycloak', 'keycloak')?.spec.paused, true);
    assert.ok(fake.calls.some((c) => c.join(' ') === 'rollout pause deployment/keycloak -n keycloak'));
  });

  it('pauses a Rollout CR through the argo plugin', async () => {
    const fake = new FakeKubectl();
    fake.set('rollout', 'argocd', 'myapp', makeObject({ paused: false }, { phase: 'Progressing' }));
    const result = await pauseRollout('myapp', 'argocd', depsFor(fake));
    assert.equal(result.success, true);
    assert.equal(result.kind, 'rollout');
    assert.ok(fake.calls.some((c) => c.join(' ') === 'argo rollouts pause myapp -n argocd'));
  });

  it('is a no-op success when already paused (no mutation call)', async () => {
    const fake = new FakeKubectl();
    fake.set('deployment', 'keycloak', 'keycloak', makeObject({ paused: true }));
    const result = await pauseRollout('keycloak', 'keycloak', depsFor(fake));
    assert.equal(result.success, true);
    assert.equal(result.paused, true);
    assert.match(result.message, /already paused/);
    assert.equal(fake.calls.filter((c) => c[0] === 'rollout').length, 0);
  });

  it('throws when the pause does not take effect on re-read', async () => {
    const fake = new FakeKubectl();
    // A fake that reports success for the pause but never flips spec.paused.
    const run = async (cmd: string, args: string[]): Promise<CommandWaitResult> => {
      fake.calls.push(args);
      if (args[0] === 'get') {
        return okResult(
          JSON.stringify({ metadata: { name: 'keycloak', namespace: 'keycloak' }, spec: { paused: false }, status: {} })
        );
      }
      if (args[0] === 'rollout' || args[0] === 'argo') return okResult('paused');
      throw new Error(`unhandled ${args.join(' ')}`);
    };
    await assert.rejects(
      pauseRollout('keycloak', 'keycloak', {
        probeCluster: async () => true,
        run: (cmd, args) => run(cmd, args),
        sleep: async () => {},
        projectRoot: '/tmp/fake-root',
      }),
      /did not take effect/
    );
  });

  it('resumes a paused workload and verifies', async () => {
    const fake = new FakeKubectl();
    fake.set('statefulset', 'postgres', 'postgres-postgresql', makeObject({ paused: true }));
    const result = await resumeRollout('postgres-postgresql', 'postgres', depsFor(fake));
    assert.equal(result.success, true);
    assert.equal(result.paused, false);
    assert.equal(fake.get('statefulset', 'postgres', 'postgres-postgresql')?.spec.paused, false);
  });

  it('throws when the workload does not exist', async () => {
    const fake = new FakeKubectl();
    await assert.rejects(pauseRollout('ghost', 'default', depsFor(fake)), /No Rollout, Deployment/);
  });
});

describe('setCanaryWeight', () => {
  it('annotates the Service and verifies the annotation by re-read', async () => {
    const fake = new FakeKubectl();
    fake.set('service', 'nextcloud', 'nextcloud', makeObject());
    const result = await setCanaryWeight('nextcloud', 'nextcloud', 30, depsFor(fake));
    assert.equal(result.success, true);
    assert.equal(result.weight, 30);
    assert.match(result.message, /verified by re-read/);
    const annotations = fake.get('service', 'nextcloud', 'nextcloud')?.metadata
      .annotations as Record<string, string>;
    assert.match(must(annotations['traefik.ingress.kubernetes.io/service.weights']), /nextcloud-canary:30/);
  });

  it('bounds the weight to 0..100', async () => {
    const fake = new FakeKubectl();
    fake.set('service', 'nextcloud', 'nextcloud', makeObject());
    const result = await setCanaryWeight('nextcloud', 'nextcloud', 250, depsFor(fake));
    assert.equal(result.weight, 100);
  });

  it('throws ClusterUnavailableError when kubectl cannot reach the cluster', async () => {
    const fake = new FakeKubectl();
    fake.failAllWith = 'The connection to the server localhost:8080 was refused';
    await assert.rejects(
      setCanaryWeight('nextcloud', 'nextcloud', 30, depsFor(fake)),
      ClusterUnavailableError
    );
  });

  it('throws when the annotation does not land on re-read', async () => {
    const fake = new FakeKubectl();
    // Service exists but the annotate is a no-op (never lands).
    const run = async (cmd: string, args: string[]): Promise<CommandWaitResult> => {
      fake.calls.push(args);
      if (args[0] === 'annotate') return okResult('service/nextcloud annotated');
      if (args[0] === 'get') {
        return okResult(
          JSON.stringify({
            metadata: { name: 'nextcloud', namespace: 'nextcloud', annotations: {} },
            spec: {},
            status: {},
          })
        );
      }
      throw new Error(`unhandled ${args.join(' ')}`);
    };
    await assert.rejects(
      setCanaryWeight('nextcloud', 'nextcloud', 30, {
        probeCluster: async () => true,
        run: (cmd, args) => run(cmd, args),
        sleep: async () => {},
        projectRoot: '/tmp/fake-root',
      }),
      /did not take effect/
    );
  });
});

describe('promoteRollout', () => {
  it('promotes a Rollout CR through the plugin and verifies it is not Degraded', async () => {
    const fake = new FakeKubectl();
    fake.set(
      'rollout',
      'argocd',
      'myapp',
      makeObject({ paused: false }, { phase: 'Progressing', canary: { weights: { canary: 20 } }, currentStepIndex: 1 })
    );
    const result = await promoteRollout('myapp', 'argocd', false, depsFor(fake));
    assert.equal(result.success, true);
    assert.match(result.message, /next step/);
    assert.ok(fake.calls.some((c) => c.join(' ') === 'argo rollouts promote myapp -n argocd'));
  });

  it('rejects promotion of a plain Deployment (not an Argo Rollout)', async () => {
    const fake = new FakeKubectl();
    fake.set('deployment', 'traefik', 'traefik', makeObject({ paused: false }));
    await assert.rejects(
      promoteRollout('traefik', 'traefik', false, depsFor(fake)),
      /not an Argo Rollout/
    );
  });

  it('throws when the rollout is Degraded after promotion', async () => {
    const fake = new FakeKubectl();
    fake.set(
      'rollout',
      'argocd',
      'myapp',
      makeObject({ paused: false }, { phase: 'Degraded', canary: { weights: { canary: 20 } }, currentStepIndex: 1 })
    );
    await assert.rejects(promoteRollout('myapp', 'argocd', false, depsFor(fake)), /Degraded|did not take effect|not Degraded/);
  });

  it('throws when the rollout does not exist', async () => {
    const fake = new FakeKubectl();
    await assert.rejects(promoteRollout('ghost', 'default', false, depsFor(fake)), /No Rollout named/);
  });
});

describe('abortRollout', () => {
  it('aborts through the plugin and verifies the Degraded phase by re-read', async () => {
    const fake = new FakeKubectl();
    fake.set(
      'rollout',
      'argocd',
      'myapp',
      makeObject({ paused: false }, { phase: 'Progressing', canary: { weights: { canary: 40 } }, currentStepIndex: 2 })
    );
    const result = await abortRollout('myapp', 'argocd', depsFor(fake));
    assert.equal(result.success, true);
    const after = fake.get('rollout', 'argocd', 'myapp');
    assert.equal(after?.status.phase, 'Degraded');
    assert.deepEqual(
      (after?.status.canary as Record<string, unknown>).weights,
      { canary: 0 }
    );
  });

  it('throws when the rollout never leaves Progressing after abort', async () => {
    const fake = new FakeKubectl();
    // Abort reports success but the phase never changes.
    const run = async (cmd: string, args: string[]): Promise<CommandWaitResult> => {
      fake.calls.push(args);
      if (args[0] === 'argo') return okResult('rollout/myapp aborted');
      if (args[0] === 'get') {
        return okResult(
          JSON.stringify({
            metadata: { name: 'myapp', namespace: 'argocd' },
            spec: { paused: false },
            status: { phase: 'Progressing', canary: { weights: { canary: 40 } }, currentStepIndex: 2 },
          })
        );
      }
      throw new Error(`unhandled ${args.join(' ')}`);
    };
    await assert.rejects(
      abortRollout('myapp', 'argocd', {
        probeCluster: async () => true,
        run: (cmd, args) => run(cmd, args),
        sleep: async () => {},
        projectRoot: '/tmp/fake-root',
      }),
      /did not take effect|Degraded|Aborted/
    );
  });

  it('rejects abort of a plain Deployment', async () => {
    const fake = new FakeKubectl();
    fake.set('deployment', 'traefik', 'traefik', makeObject({ paused: false }));
    await assert.rejects(abortRollout('traefik', 'traefik', depsFor(fake)), /not an Argo Rollout/);
  });
});

describe('listRollouts honesty (no fabricated revisions/weights)', () => {
  it('projects plain Deployments from real state, canaryRevision none', async () => {
    const deployments = {
      items: [
        {
          metadata: {
            name: 'web',
            namespace: 'prod',
            creationTimestamp: '2026-12-01T00:00:00Z',
            annotations: { 'deployment.kubernetes.io/revision': '7' },
          },
          spec: {
            replicas: 3,
            template: { spec: { containers: [{ image: 'localhost:5001/web:1.2.3' }] } },
          },
          status: { readyReplicas: 3, conditions: [] },
        },
      ],
    };
    const rollouts = await listRollouts(undefined, {
      execKubectl: async (args) =>
        args[1] === 'rollouts'
          ? { stdout: JSON.stringify({ items: [] }) }
          : { stdout: JSON.stringify(deployments) },
    });
    assert.equal(rollouts.length, 1);
    assert.equal(rollouts[0]?.status, 'Healthy');
    assert.equal(rollouts[0]?.stableRevision, 'rev 7 localhost:5001/web:1.2.3');
    assert.equal(rollouts[0]?.canaryRevision, 'none');
    assert.equal(rollouts[0]?.canaryWeight, 0);
    assert.deepEqual(rollouts[0]?.replicas, { desired: 3, stable: 3, canary: 0 });
  });

  it('reports unknown/0 for absent Rollout CR status fields', async () => {
    const crs = {
      items: [
        {
          metadata: { name: 'api', namespace: 'prod', creationTimestamp: '2026-12-01T00:00:00Z' },
          spec: { replicas: 2, strategy: { canary: { steps: [{}, {}, {}] } } },
          status: {},
        },
      ],
    };
    const rollouts = await listRollouts(undefined, {
      execKubectl: async () => ({ stdout: JSON.stringify(crs) }),
    });
    assert.equal(rollouts.length, 1);
    assert.equal(rollouts[0]?.stableRevision, 'unknown');
    assert.equal(rollouts[0]?.canaryRevision, 'unknown');
    assert.equal(rollouts[0]?.canaryWeight, 0);
    assert.equal(rollouts[0]?.currentStep, 0);
    assert.equal(rollouts[0]?.totalSteps, 3);
    assert.deepEqual(rollouts[0]?.replicas, { desired: 2, stable: 0, canary: 0 });
  });
});
