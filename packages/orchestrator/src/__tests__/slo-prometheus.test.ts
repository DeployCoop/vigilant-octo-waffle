/**
 * SLO studio × Prometheus wiring tests (track 4, #160 follow-up).
 *
 * Pins the contract where sloth's recording rules fill the SLO
 * record: per-window burn rates from the rate rules, REAL cumulative
 * consumption from the period-budget rule (which is what makes
 * EXHAUSTED reachable), and live p99 latency from the traefik
 * histogram. The Prometheus session is a fake answering by query
 * string; no test here touches a real cluster.
 *
 * The traps pinned here:
 * - EXHAUSTED fires ONLY on measured remaining <= 0. Snapshot
 *   extrapolation can show remaining 0 while the service is merely
 *   WARNING — that must never exhaust.
 * - Prometheus down (connect throws ClusterUnavailableError) or a
 *   rule with no series degrades that field to the Phase 2 snapshot
 *   behaviour — never a fabricated value, never a 503 for the page.
 * - A bad query (plain Error) propagates: a code bug must fail
 *   loudly, not silently render snapshot values as live ones.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  calculateBurnRates,
  getServiceSlos,
  slothBudgetRemainingQuery,
  slothBurnRateQuery,
  slothErrorBudgetQuery,
  type SloDeps,
} from '../slo.js';
import { ClusterUnavailableError } from '../errors.js';
import type { PrometheusSession } from '../prometheus.js';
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

/** Fake Prometheus session answering each query from a lookup. */
function fakeSession(
  answer: (query: string) => number | null,
  seen: string[] = []
): PrometheusSession {
  return {
    queryInstant: async (query: string) => {
      seen.push(query);
      return answer(query);
    },
    queryRange: async () => [],
  };
}

/** Build a lookup from exact query string → value. */
function answersFrom(map: Record<string, number>): (query: string) => number | null {
  return (query: string) => (query in map ? map[query] : null);
}

describe('getServiceSlos with Prometheus', () => {
  it('fills per-window burn rates and measured budget from the sloth rules', async () => {
    const seen: string[] = [];
    const deps: SloDeps = {
      probeCluster: async () => true,
      // nextcloud: 98 of 100 containers ready → snapshot burn would be 4 on all windows.
      listPods: async (ns) =>
        ns === 'nextcloud' ? [pod('nextcloud-app', ns, 98, 100)] : [pod(`${ns}-pod`, ns, 1, 1)],
      getRolloutTarget: async () => ({ paused: false }),
      connectPrometheus: async () =>
        fakeSession(
          answersFrom({
            // nextcloud budget rate is 0.005 (99.5%): 0.02/0.005=4x, 0.01/0.005=2x, 0.005/0.005=1x.
            [slothBurnRateQuery('nextcloud-availability', '1h')]: 0.02,
            [slothBurnRateQuery('nextcloud-availability', '6h')]: 0.01,
            [slothBurnRateQuery('nextcloud-availability', '1d')]: 0.005,
            [slothErrorBudgetQuery('nextcloud-availability')]: 0.005,
            [slothBudgetRemainingQuery('nextcloud-availability')]: 0.5,
          }),
          seen
        ),
    };
    const slos = await getServiceSlos(deps);
    const nextcloud = slos.find((s) => s.id === 'slo-nextcloud');
    assert.ok(nextcloud);
    // The three windows now differ — the point of the follow-up.
    assert.equal(nextcloud.burnRate1h, 4);
    assert.equal(nextcloud.burnRate6h, 2);
    assert.equal(nextcloud.burnRate24h, 1);
    // Measured consumption: (1 - 0.5) * 216 min budget = 108 min.
    assert.equal(nextcloud.consumedMinutes, 108);
    assert.equal(nextcloud.errorBudgetRemainingPct, 50);
    assert.equal(nextcloud.status, 'WARNING');
    // Nextcloud has no latency histogram: p99 stays honestly null.
    assert.equal(nextcloud.currentLatencyP99Ms, null);
    // The exact queries issued, including the 1d (not 24h) rule.
    for (const q of [
      slothBurnRateQuery('nextcloud-availability', '1h'),
      slothBurnRateQuery('nextcloud-availability', '6h'),
      slothBurnRateQuery('nextcloud-availability', '1d'),
      slothErrorBudgetQuery('nextcloud-availability'),
      slothBudgetRemainingQuery('nextcloud-availability'),
    ]) {
      assert.ok(seen.includes(q), `expected query ${q}`);
    }
    assert.ok(!seen.some((q) => q.includes('histogram_quantile') && !q.includes('traefik_entrypoint')),
      'the only histogram query is traefik’s');
  });

  it('reports EXHAUSTED only on measured remaining <= 0', async () => {
    const deps: SloDeps = {
      ...ALL_HEALTHY,
      connectPrometheus: async () =>
        fakeSession(
          answersFrom({
            // Pods are fully ready (snapshot burn 0), but the measured
            // 30d budget is gone: the service IS exhausted.
            [slothBudgetRemainingQuery('keycloak-availability')]: 0,
          })
        ),
    };
    const slos = await getServiceSlos(deps);
    const keycloak = slos.find((s) => s.id === 'slo-keycloak');
    assert.ok(keycloak);
    assert.equal(keycloak.status, 'EXHAUSTED');
    assert.equal(keycloak.consumedMinutes, 43.2);
    assert.equal(keycloak.errorBudgetRemainingPct, 0);
    assert.equal(keycloak.burnRate1h, 0);
  });

  it('reports EXHAUSTED when the measured budget is over-consumed (remaining < 0)', async () => {
    const deps: SloDeps = {
      ...ALL_HEALTHY,
      connectPrometheus: async () =>
        fakeSession(
          answersFrom({
            [slothBudgetRemainingQuery('postgres-postgresql-availability')]: -0.25,
          })
        ),
    };
    const slos = await getServiceSlos(deps);
    const postgres = slos.find((s) => s.id === 'slo-postgres');
    assert.ok(postgres);
    assert.equal(postgres.status, 'EXHAUSTED');
    // Over-consumption is honest: 1.25x the 4.32 min budget.
    assert.equal(postgres.consumedMinutes, 5.4);
    assert.equal(postgres.errorBudgetRemainingPct, 0);
  });

  it('does NOT exhaust on snapshot-extrapolated remaining 0 when Prometheus is down', async () => {
    const deps: SloDeps = {
      probeCluster: async () => true,
      // nextcloud 98% ready: snapshot consumed 864 of a 216 min budget, remaining 0.
      listPods: async (ns) =>
        ns === 'nextcloud' ? [pod('nextcloud-app', ns, 98, 100)] : [pod(`${ns}-pod`, ns, 1, 1)],
      getRolloutTarget: async () => ({ paused: false }),
      connectPrometheus: async () => {
        throw new ClusterUnavailableError();
      },
    };
    const slos = await getServiceSlos(deps);
    const nextcloud = slos.find((s) => s.id === 'slo-nextcloud');
    assert.ok(nextcloud);
    assert.equal(nextcloud.errorBudgetRemainingPct, 0);
    assert.equal(nextcloud.status, 'WARNING');
    assert.equal(nextcloud.currentLatencyP99Ms, null);
  });

  it('degrades a service to snapshot values when its queries stop answering mid-call', async () => {
    const deps: SloDeps = {
      ...ALL_HEALTHY,
      connectPrometheus: async () =>
        fakeSession(() => {
          throw new ClusterUnavailableError();
        }),
    };
    const slos = await getServiceSlos(deps);
    assert.equal(slos.length, 4);
    for (const slo of slos) {
      assert.equal(slo.burnRate1h, 0);
      assert.equal(slo.status, 'HEALTHY');
      assert.equal(slo.currentLatencyP99Ms, null);
    }
  });

  it('falls back per-window when one rate rule has no series', async () => {
    const deps: SloDeps = {
      ...ALL_HEALTHY,
      connectPrometheus: async () =>
        fakeSession(
          answersFrom({
            // keycloak budget rate is 0.001 (99.9%): 0.003 -> 3x, 0.001 -> 1x; 6h absent.
            [slothBurnRateQuery('keycloak-availability', '1h')]: 0.003,
            [slothBurnRateQuery('keycloak-availability', '1d')]: 0.001,
          })
        ),
    };
    const slos = await getServiceSlos(deps);
    const keycloak = slos.find((s) => s.id === 'slo-keycloak');
    assert.ok(keycloak);
    assert.equal(keycloak.burnRate1h, 3);
    assert.equal(keycloak.burnRate6h, 0); // snapshot fallback (pods fully ready)
    assert.equal(keycloak.burnRate24h, 1);
    assert.equal(keycloak.status, 'WARNING');
  });

  it('prefers the deployed error budget over the local target', async () => {
    const deps: SloDeps = {
      ...ALL_HEALTHY,
      connectPrometheus: async () =>
        fakeSession(
          answersFrom({
            // Deployed objective is 99.8% (budget 0.002), not the local 99.9% (0.001).
            [slothBurnRateQuery('keycloak-availability', '1h')]: 0.02,
            [slothErrorBudgetQuery('keycloak-availability')]: 0.002,
            [slothBudgetRemainingQuery('keycloak-availability')]: 0.9,
          })
        ),
    };
    const slos = await getServiceSlos(deps);
    const keycloak = slos.find((s) => s.id === 'slo-keycloak');
    assert.ok(keycloak);
    assert.equal(keycloak.burnRate1h, 10); // 0.02 / 0.002, not / 0.001
    assert.equal(keycloak.errorBudgetTotalMinutes, 86.4); // 0.002 * 43200
    assert.equal(keycloak.consumedMinutes, 8.64); // (1 - 0.9) * 86.4
    assert.equal(keycloak.errorBudgetRemainingPct, 90);
  });

  it('fills live p99 latency for traefik from its histogram, null for the rest', async () => {
    const seen: string[] = [];
    const deps: SloDeps = {
      ...ALL_HEALTHY,
      connectPrometheus: async () =>
        fakeSession((query) => {
          if (query.includes('histogram_quantile')) return 0.087; // seconds
          return null;
        }, seen),
    };
    const slos = await getServiceSlos(deps);
    const traefik = slos.find((s) => s.id === 'slo-traefik');
    assert.ok(traefik);
    assert.equal(traefik.currentLatencyP99Ms, 87);
    assert.ok(
      seen.some(
        (q) =>
          q ===
          'histogram_quantile(0.99, sum by (le) (rate(traefik_entrypoint_request_duration_seconds_bucket{entrypoint!="metrics"}[5m])))'
      ),
      'expected the exact traefik histogram query'
    );
    for (const slo of slos) {
      if (slo.id === 'slo-traefik') continue;
      assert.equal(slo.currentLatencyP99Ms, null);
    }
    // No histogram query was issued for any other service.
    assert.equal(seen.filter((q) => q.includes('histogram_quantile')).length, 1);
  });

  it('lets a bad query fail loudly instead of silently showing snapshot values as live', async () => {
    const deps: SloDeps = {
      ...ALL_HEALTHY,
      connectPrometheus: async () =>
        fakeSession(() => {
          throw new Error('Prometheus query failed: bad_data');
        }),
    };
    await assert.rejects(getServiceSlos(deps), /bad_data/);
  });
});

describe('calculateBurnRates with Prometheus', () => {
  it('reflects measured burn and remaining in time-to-exhaustion', async () => {
    const deps: SloDeps = {
      ...ALL_HEALTHY,
      connectPrometheus: async () =>
        fakeSession(
          answersFrom({
            [slothBurnRateQuery('keycloak-availability', '1h')]: 0.01, // 10x vs 0.001 budget
            [slothBudgetRemainingQuery('keycloak-availability')]: 0.25,
          })
        ),
    };
    const telemetry = await calculateBurnRates('slo-keycloak', deps);
    assert.ok(telemetry);
    assert.equal(telemetry.burnRate1h, 10);
    assert.equal(telemetry.burnRate6h, 0); // absent rule -> snapshot fallback
    // (25% of 720h) / 10x = 18h.
    assert.equal(telemetry.timeToExhaustionHours, 18);
    assert.match(telemetry.recommendation, /NOT been tripped/);
  });
});
