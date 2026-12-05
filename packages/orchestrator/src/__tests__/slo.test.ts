/**
 * SLO studio tests (Phase 2).
 *
 * The old studio returned four hardcoded records and flipped an
 * in-memory boolean while claiming to halt Argo Rollouts. These tests
 * pin the replacement contract: availability, burn rates and budgets
 * are computed from real pod readiness, the breaker state is read live
 * from the workload's paused state, and the toggle pauses/resumes the
 * real workload (verified by re-read) — or reports failure. No-cluster
 * is ClusterUnavailableError, never a fabricated record.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  calculateBurnRates,
  getServiceSlos,
  toggleSloCircuitBreaker,
  type SloDeps,
} from '../slo.js';
import { ClusterUnavailableError } from '../errors.js';
import type { PodInfo } from '../k8s.js';

function pod(name: string, namespace: string, readyContainers: number, totalContainers: number): PodInfo {
  return {
    name,
    namespace,
    status: 'Running',
    ready: `${readyContainers}/${totalContainers}`,
    restarts: 0,
    age: '2d',
    ip: '10.244.0.1',
    node: 'node-1',
    containers: Array.from({ length: totalContainers }, (_, i) => ({
      name: `c${i}`,
      image: 'img:latest',
      ready: i < readyContainers,
      restartCount: 0,
    })),
  };
}

const ALL_HEALTHY: SloDeps = {
  probeCluster: async () => true,
  listPods: async (ns) => [pod(`${ns}-pod`, ns, 1, 1)],
  getRolloutTarget: async () => ({ paused: false }),
};

describe('getServiceSlos', () => {
  it('computes availability 100, burn 0 and full budget from fully-ready pods', async () => {
    const slos = await getServiceSlos(ALL_HEALTHY);
    assert.equal(slos.length, 4);
    for (const slo of slos) {
      assert.equal(slo.currentAvailability, 100);
      assert.equal(slo.burnRate1h, 0);
      assert.equal(slo.errorBudgetRemainingPct, 100);
      assert.equal(slo.status, 'HEALTHY');
      assert.equal(slo.circuitBreakerTripped, false);
      // Prometheus is unavailable in this fixture (no Prometheus pod
      // in the mocked pod lists), so p99 latency is honestly null.
      assert.equal(slo.currentLatencyP99Ms, null);
    }
    const keycloak = slos.find((s) => s.id === 'slo-keycloak');
    assert.equal(keycloak?.errorBudgetTotalMinutes, 43.2);
    const postgres = slos.find((s) => s.id === 'slo-postgres');
    assert.equal(postgres?.errorBudgetTotalMinutes, 4.32);
  });

  it('derives burn rate and budget from the live ready ratio', async () => {
    const deps: SloDeps = {
      probeCluster: async () => true,
      // nextcloud: 98 of 100 containers ready → 98% availability.
      listPods: async (ns) =>
        ns === 'nextcloud' ? [pod('nextcloud-app', ns, 98, 100)] : [pod(`${ns}-pod`, ns, 1, 1)],
      getRolloutTarget: async () => ({ paused: false }),
    };
    const slos = await getServiceSlos(deps);
    const nextcloud = slos.find((s) => s.id === 'slo-nextcloud');
    assert.ok(nextcloud);
    assert.equal(nextcloud.currentAvailability, 98);
    // error rate 2 / budget rate 0.5 = 4x burn.
    assert.equal(nextcloud.burnRate1h, 4);
    assert.equal(nextcloud.burnRate6h, 4);
    assert.equal(nextcloud.burnRate24h, 4);
    assert.equal(nextcloud.status, 'WARNING');
    // Snapshot extrapolation: consumed = 2% of 30 days = 864 min of a 216 min budget.
    assert.equal(nextcloud.consumedMinutes, 864);
    assert.equal(nextcloud.errorBudgetRemainingPct, 0);
  });

  it('reports a tripped breaker from the workload paused state, not a stored flag', async () => {
    const deps: SloDeps = {
      ...ALL_HEALTHY,
      getRolloutTarget: async (name) =>
        name === 'nextcloud' ? { paused: true } : { paused: false },
    };
    const slos = await getServiceSlos(deps);
    const nextcloud = slos.find((s) => s.id === 'slo-nextcloud');
    assert.equal(nextcloud?.circuitBreakerTripped, true);
    assert.equal(nextcloud?.status, 'CRITICAL_BURN');
    const keycloak = slos.find((s) => s.id === 'slo-keycloak');
    assert.equal(keycloak?.circuitBreakerTripped, false);
    assert.equal(keycloak?.status, 'HEALTHY');
  });

  it('omits a service with no pods instead of inventing its numbers', async () => {
    const deps: SloDeps = {
      probeCluster: async () => true,
      listPods: async (ns) => (ns === 'postgres' ? [] : [pod(`${ns}-pod`, ns, 1, 1)]),
      getRolloutTarget: async () => ({ paused: false }),
    };
    const slos = await getServiceSlos(deps);
    assert.equal(slos.length, 3);
    assert.equal(slos.some((s) => s.id === 'slo-postgres'), false);
  });

  it('throws ClusterUnavailableError with no cluster', async () => {
    await assert.rejects(
      getServiceSlos({ probeCluster: async () => false }),
      ClusterUnavailableError
    );
  });
});

describe('calculateBurnRates', () => {
  it('returns null for an unknown service (C4)', async () => {
    assert.equal(await calculateBurnRates('slo-nope', ALL_HEALTHY), null);
  });

  it('reports 9999h to exhaustion at zero burn and healthy recommendations', async () => {
    const telemetry = await calculateBurnRates('slo-keycloak', ALL_HEALTHY);
    assert.ok(telemetry);
    assert.equal(telemetry.burnRate1h, 0);
    assert.equal(telemetry.timeToExhaustionHours, 9999);
    assert.equal(telemetry.circuitBreakerActive, false);
    assert.match(telemetry.recommendation, /healthy/i);
  });

  it('does not claim the breaker halted promotion when it has not been tripped', async () => {
    const deps: SloDeps = {
      probeCluster: async () => true,
      listPods: async (ns) =>
        ns === 'nextcloud' ? [pod('nextcloud-app', ns, 1, 2)] : [pod(`${ns}-pod`, ns, 1, 1)],
      getRolloutTarget: async () => ({ paused: false }),
    };
    const telemetry = await calculateBurnRates('slo-nextcloud', deps);
    assert.ok(telemetry);
    assert.equal(telemetry.burnRate1h, 100);
    assert.equal(telemetry.circuitBreakerActive, false);
    assert.match(telemetry.recommendation, /NOT been tripped/);
  });

  it('reports the breaker as active only when the workload is really paused', async () => {
    const deps: SloDeps = {
      probeCluster: async () => true,
      listPods: async (ns) =>
        ns === 'nextcloud' ? [pod('nextcloud-app', ns, 1, 2)] : [pod(`${ns}-pod`, ns, 1, 1)],
      getRolloutTarget: async () => ({ paused: true }),
    };
    const telemetry = await calculateBurnRates('slo-nextcloud', deps);
    assert.ok(telemetry);
    assert.equal(telemetry.circuitBreakerActive, true);
    assert.match(telemetry.recommendation, /has halted canary promotion/);
  });
});

describe('toggleSloCircuitBreaker', () => {
  it('returns success:false for an unknown service', async () => {
    const result = await toggleSloCircuitBreaker('slo-nope', true, ALL_HEALTHY);
    assert.equal(result.success, false);
  });

  it('returns success:false when the workload does not exist on the cluster', async () => {
    const deps: SloDeps = {
      ...ALL_HEALTHY,
      getRolloutTarget: async () => null,
    };
    const result = await toggleSloCircuitBreaker('slo-keycloak', true, deps);
    assert.equal(result.success, false);
    assert.match(result.message, /No workload named "keycloak"/);
  });

  it('trips the breaker by pausing the real workload', async () => {
    const calls: Array<[string, string]> = [];
    const deps: SloDeps = {
      ...ALL_HEALTHY,
      pauseRollout: async (name, ns) => {
        calls.push([name, ns]);
        return { success: true, paused: true, message: 'Paused deployment keycloak (verified).' };
      },
      resumeRollout: async () => {
        throw new Error('must not resume on a trip');
      },
    };
    const result = await toggleSloCircuitBreaker('slo-keycloak', true, deps);
    assert.equal(result.success, true);
    assert.equal(result.tripped, true);
    assert.deepEqual(calls, [['keycloak', 'keycloak']]);
  });

  it('resets the breaker by resuming the real workload', async () => {
    const deps: SloDeps = {
      ...ALL_HEALTHY,
      getRolloutTarget: async () => ({ paused: true }),
      pauseRollout: async () => {
        throw new Error('must not pause on a reset');
      },
      resumeRollout: async (name, ns) => {
        assert.equal(name, 'traefik');
        assert.equal(ns, 'traefik');
        return { success: true, paused: false, message: 'Resumed deployment traefik (verified).' };
      },
    };
    const result = await toggleSloCircuitBreaker('slo-traefik', false, deps);
    assert.equal(result.success, true);
    assert.equal(result.tripped, false);
  });

  it('throws ClusterUnavailableError with no cluster', async () => {
    await assert.rejects(
      toggleSloCircuitBreaker('slo-keycloak', true, { probeCluster: async () => false }),
      ClusterUnavailableError
    );
  });
});
