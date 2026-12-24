/**
 * Prometheus client tests (track 4, #160 follow-up).
 *
 * The client reads real SLO telemetry from the main KPS Prometheus
 * over its HTTP API. These tests pin the discovery + failure
 * contract with a mocked fetch: ClusterIP first, localhost
 * port-forward second, ClusterUnavailableError when nothing
 * answers, a plain Error when a base answers but the query fails,
 * and null (never a fabricated value) when a query matches no
 * series. No test here touches a real cluster.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  PROMETHEUS_LOCAL_FORWARD,
  PROMETHEUS_NAMESPACE,
  PROMETHEUS_POD_NAME_PREFIX,
  PROMETHEUS_PORT,
  PROMETHEUS_SERVICE,
  connectPrometheus,
  ensurePrometheusRunning,
  parseInstantResponse,
  parseRangeResponse,
  queryPrometheusInstant,
  queryPrometheusRange,
  resolvePrometheusBaseUrls,
  type PrometheusClientDeps,
} from '../prometheus.js';
import { ClusterUnavailableError } from '../errors.js';
import type { PodInfo } from '../k8s.js';
import { must } from './helpers.js';

function pod(name: string, status = 'Running'): PodInfo {
  return {
    name,
    namespace: PROMETHEUS_NAMESPACE,
    status,
    ready: '1/1',
    restarts: 0,
    age: '2d',
    ip: '10.244.0.9',
    node: 'node-1',
    containers: [{ name: 'prometheus', image: 'prometheus:v3.1.0', ready: true, restartCount: 0 }],
  };
}

const PROM_POD = `${PROMETHEUS_POD_NAME_PREFIX}0`;

/** Minimal fetch Response stub: only what the client reads. */
function fakeResponse(ok: boolean, status: number, body: unknown) {
  return {
    ok,
    status,
    json: async () => body,
  } as unknown as Response;
}

function instantBody(value: string | null) {
  if (value === null) return { status: 'success', data: { resultType: 'vector', result: [] } };
  return {
    status: 'success',
    data: { resultType: 'vector', result: [{ metric: {}, value: [1700000000, value] }] },
  };
}

function rangeBody(values: Array<[number, string]> | null) {
  if (values === null) return { status: 'success', data: { resultType: 'matrix', result: [] } };
  return {
    status: 'success',
    data: { resultType: 'matrix', result: [{ metric: {}, values }] },
  };
}

describe('ensurePrometheusRunning', () => {
  it('throws ClusterUnavailableError with no cluster', async () => {
    await assert.rejects(
      ensurePrometheusRunning({ probeCluster: async () => false }),
      ClusterUnavailableError
    );
  });

  it('throws ClusterUnavailableError with the install hint when no Prometheus pod is Running', async () => {
    const deps: PrometheusClientDeps = {
      probeCluster: async () => true,
      listPods: async () => [pod('prometheus-operator-abc', 'Running'), pod(PROM_POD, 'Pending')],
    };
    await assert.rejects(ensurePrometheusRunning(deps), (err: unknown) => {
      assert.ok(err instanceof ClusterUnavailableError);
      assert.match(err.message, /kube-prometheus-stack/);
      assert.match(err.message, /port-forward/);
      return true;
    });
  });

  it('returns the count of Running Prometheus pods', async () => {
    const deps: PrometheusClientDeps = {
      probeCluster: async () => true,
      listPods: async () => [pod(PROM_POD), pod('kube-state-metrics-xyz')],
    };
    assert.equal(await ensurePrometheusRunning(deps), 1);
  });
});

describe('resolvePrometheusBaseUrls', () => {
  it('puts the Service ClusterIP first and the port-forward second', async () => {
    const bases = await resolvePrometheusBaseUrls({
      getServiceClusterIP: async (ns, name) => {
        assert.equal(ns, PROMETHEUS_NAMESPACE);
        assert.equal(name, PROMETHEUS_SERVICE);
        return '10.43.1.5';
      },
    });
    assert.deepEqual(bases, [`http://10.43.1.5:${PROMETHEUS_PORT}`, `http://${PROMETHEUS_LOCAL_FORWARD}`]);
  });

  it('falls back to the port-forward alone when the Service cannot be read', async () => {
    const bases = await resolvePrometheusBaseUrls({
      getServiceClusterIP: async () => null,
    });
    assert.deepEqual(bases, [`http://${PROMETHEUS_LOCAL_FORWARD}`]);
  });

  it('falls back to the port-forward alone when the Service read throws', async () => {
    const bases = await resolvePrometheusBaseUrls({
      getServiceClusterIP: async () => {
        throw new Error('Kubernetes API not connected');
      },
    });
    assert.deepEqual(bases, [`http://${PROMETHEUS_LOCAL_FORWARD}`]);
  });
});

describe('parseInstantResponse / parseRangeResponse', () => {
  it('parses the first series value, or null when no series match', () => {
    assert.equal(parseInstantResponse(instantBody('0.023')), 0.023);
    assert.equal(parseInstantResponse(instantBody(null)), null);
    assert.equal(parseInstantResponse(instantBody('NaN')), null);
  });

  it('throws a plain Error on a Prometheus error status, never a value', () => {
    assert.throws(
      () => parseInstantResponse({ status: 'error', error: 'bad_data: invalid parameter "query"' }),
      /bad_data/
    );
    assert.throws(() => parseInstantResponse({ status: 'success' }), /malformed/);
    assert.throws(() => parseInstantResponse('nope'), /malformed/);
  });

  it('parses range samples, or [] when no series match', () => {
    assert.deepEqual(
      parseRangeResponse(
        rangeBody([
          [1700000000, '1.5'],
          [1700000060, '2.5'],
        ])
      ),
      [
        { timestamp: 1700000000, value: 1.5 },
        { timestamp: 1700000060, value: 2.5 },
      ]
    );
    assert.deepEqual(parseRangeResponse(rangeBody(null)), []);
    assert.throws(
      () => parseRangeResponse({ status: 'error', error: 'timed out' }),
      /timed out/
    );
  });
});

describe('queryPrometheusInstant', () => {
  const baseUrls = ['http://10.43.1.5:9090', 'http://localhost:9090'];

  it('queries /api/v1/query on the first base and returns the value', async () => {
    const seen: string[] = [];
    const fetchFn = (async (url: string) => {
      seen.push(url);
      return fakeResponse(true, 200, instantBody('0.42'));
    }) as typeof fetch;
    const value = await queryPrometheusInstant('slo:sli_error:ratio_rate1h{sloth_id="x"}', {
      baseUrls,
      fetchFn,
    });
    assert.equal(value, 0.42);
    assert.equal(seen.length, 1);
    assert.ok(must(seen[0]).startsWith('http://10.43.1.5:9090/api/v1/query?'));
    assert.ok(must(seen[0]).includes('query=slo%3Asli_error%3Aratio_rate1h'));
  });

  it('returns null when the query matches no series — never a fabricated value', async () => {
    const fetchFn = (async () =>
      fakeResponse(true, 200, instantBody(null))) as typeof fetch;
    const value = await queryPrometheusInstant('slo:sli_error:ratio_rate1h{sloth_id="missing"}', {
      baseUrls,
      fetchFn,
    });
    assert.equal(value, null);
  });

  it('falls back to the port-forward when the ClusterIP does not answer', async () => {
    const seen: string[] = [];
    const fetchFn = (async (url: string) => {
      seen.push(url);
      if (url.startsWith('http://10.43.1.5')) throw new TypeError('fetch failed');
      return fakeResponse(true, 200, instantBody('1.25'));
    }) as typeof fetch;
    const value = await queryPrometheusInstant('up', { baseUrls, fetchFn });
    assert.equal(value, 1.25);
    assert.deepEqual(
      seen.map((u) => new URL(u).host),
      ['10.43.1.5:9090', 'localhost:9090']
    );
  });

  it('throws ClusterUnavailableError when no base answers', async () => {
    const fetchFn = (async () => {
      throw new TypeError('fetch failed');
    }) as typeof fetch;
    await assert.rejects(
      queryPrometheusInstant('up', { baseUrls, fetchFn }),
      ClusterUnavailableError
    );
  });

  it('throws a plain Error, not ClusterUnavailableError, when a base answers with HTTP 400', async () => {
    const fetchFn = (async () =>
      fakeResponse(false, 400, { status: 'error', error: 'bad_data' })) as typeof fetch;
    await assert.rejects(
      queryPrometheusInstant('this is not promql {{{', { baseUrls, fetchFn }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.ok(!(err instanceof ClusterUnavailableError));
        assert.match(err.message, /HTTP 400/);
        return true;
      }
    );
  });

  it('throws a plain Error when a base answers 200 with a Prometheus error status', async () => {
    const fetchFn = (async () =>
      fakeResponse(true, 200, { status: 'error', error: 'invalid parameter "query"' })) as typeof fetch;
    await assert.rejects(
      queryPrometheusInstant('up', { baseUrls, fetchFn }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.ok(!(err instanceof ClusterUnavailableError));
        assert.match(err.message, /invalid parameter/);
        return true;
      }
    );
  });
});

describe('queryPrometheusRange', () => {
  it('queries /api/v1/query_range with start/end/step and returns samples', async () => {
    const seen: string[] = [];
    const fetchFn = (async (url: string) => {
      seen.push(url);
      return fakeResponse(
        true,
        200,
        rangeBody([
          [1700000000, '1'],
          [1700000900, '2'],
        ])
      );
    }) as typeof fetch;
    const start = new Date(1700000000 * 1000);
    const end = new Date(1700000900 * 1000);
    const samples = await queryPrometheusRange('up', start, end, '15m', {
      baseUrls: ['http://localhost:9090'],
      fetchFn,
    });
    assert.deepEqual(samples, [
      { timestamp: 1700000000, value: 1 },
      { timestamp: 1700000900, value: 2 },
    ]);
    const url = new URL(must(seen[0]));
    assert.equal(url.pathname, '/api/v1/query_range');
    assert.equal(url.searchParams.get('start'), '1700000000');
    assert.equal(url.searchParams.get('end'), '1700000900');
    assert.equal(url.searchParams.get('step'), '15m');
  });

  it('returns [] when the range query matches no series', async () => {
    const fetchFn = (async () =>
      fakeResponse(true, 200, rangeBody(null))) as typeof fetch;
    const samples = await queryPrometheusRange('up', new Date(0), new Date(1000), '15m', {
      baseUrls: ['http://localhost:9090'],
      fetchFn,
    });
    assert.deepEqual(samples, []);
  });

  it('throws ClusterUnavailableError when no base answers', async () => {
    const fetchFn = (async () => {
      throw new TypeError('fetch failed');
    }) as typeof fetch;
    await assert.rejects(
      queryPrometheusRange('up', new Date(0), new Date(1000), '15m', {
        baseUrls: ['http://localhost:9090'],
        fetchFn,
      }),
      ClusterUnavailableError
    );
  });
});

describe('connectPrometheus', () => {
  it('returns a session whose queries reuse the resolved bases', async () => {
    const seen: string[] = [];
    const fetchFn = (async (url: string) => {
      seen.push(url);
      return fakeResponse(true, 200, instantBody('0.5'));
    }) as typeof fetch;
    const session = await connectPrometheus({
      probeCluster: async () => true,
      listPods: async () => [pod(PROM_POD)],
      getServiceClusterIP: async () => '10.43.1.5',
      fetchFn,
    });
    assert.equal(await session.queryInstant('up'), 0.5);
    assert.equal(await session.queryInstant('up'), 0.5);
    // Both queries hit the ClusterIP base; the Service was read once.
    assert.equal(seen.length, 2);
    assert.ok(seen.every((u) => u.startsWith('http://10.43.1.5:9090/api/v1/query?')));
  });

  it('throws ClusterUnavailableError when no Prometheus pod is Running', async () => {
    await assert.rejects(
      connectPrometheus({
        probeCluster: async () => true,
        listPods: async () => [],
      }),
      ClusterUnavailableError
    );
  });
});
