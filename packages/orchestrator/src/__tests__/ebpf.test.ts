/**
 * eBPF studio tests (Phase 2).
 *
 * The old studio fabricated flows and DNS numbers; these tests pin the
 * replacement contract: real Hubble flows in, real records out, honest
 * nulls where Hubble cannot measure, and ClusterUnavailableError (never
 * invented numbers) when the cluster/relay is unreachable. All cluster
 * access is mocked through the EbpfDeps seams.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  aggregateHubbleFlows,
  aggregateDnsDomains,
  captureLiveFlows,
  getDnsTelemetry,
  parseCoreDnsMetrics,
} from '../ebpf.js';
import { ClusterUnavailableError } from '../errors.js';
import type { CommandWaitResult } from '../executor.js';
import type { HubbleFlow } from '../hubble.js';

function okResult(stdout: string): CommandWaitResult {
  return { code: 0, status: 'completed', logs: [], stdout, stderr: '', taskId: 'test-ok' };
}

function failResult(stderr: string): CommandWaitResult {
  return { code: 1, status: 'failed', logs: [], stdout: '', stderr, taskId: 'test-fail' };
}

function mkFlow(overrides: Partial<HubbleFlow> = {}): HubbleFlow {
  return {
    time: '2026-12-03T15:00:00.000Z',
    sourceNamespace: 'nextcloud',
    sourcePod: 'nextcloud-app-abc',
    sourceIp: '10.244.0.18',
    targetNamespace: 'postgres',
    targetPod: 'postgres-postgresql-0',
    targetIp: '10.244.0.22',
    port: 5432,
    verdict: 'FORWARDED',
    isReply: false,
    l4Protocol: 'TCP',
    tcpFlags: { syn: true, ack: true },
    ...overrides,
  };
}

const COREDNS_METRICS = [
  '# HELP coredns_dns_requests_total Total number of DNS requests.',
  '# TYPE coredns_dns_requests_total counter',
  'coredns_dns_requests_total{rcode="NOERROR",server="dns://:53",zone="."} 900',
  'coredns_dns_requests_total{rcode="NXDOMAIN",server="dns://:53",zone="."} 90',
  'coredns_dns_requests_total{rcode="SERVFAIL",server="dns://:53",zone="."} 10',
  '# HELP coredns_dns_request_duration_seconds The DNS request duration in seconds.',
  '# TYPE coredns_dns_request_duration_seconds histogram',
  'coredns_dns_request_duration_seconds_bucket{le="0.0005"} 800',
  'coredns_dns_request_duration_seconds_bucket{le="0.001"} 950',
  'coredns_dns_request_duration_seconds_bucket{le="0.005"} 990',
  'coredns_dns_request_duration_seconds_bucket{le="+Inf"} 1000',
  'coredns_dns_request_duration_seconds_sum 0.5',
  'coredns_dns_request_duration_seconds_count 1000',
].join('\n');

describe('aggregateHubbleFlows', () => {
  it('aggregates packetRate per (source, target, port, protocol) over the observed window', () => {
    const flows = [
      mkFlow({ time: '2026-12-03T15:00:00.000Z' }),
      mkFlow({ time: '2026-12-03T15:00:05.000Z' }),
      mkFlow({
        time: '2026-12-03T15:00:10.000Z',
        sourcePod: 'traefik-xyz',
        sourceNamespace: 'traefik',
        sourceIp: '10.244.0.12',
        port: 8080,
        l7Type: 'HTTP',
        httpProtocol: 'HTTP/1.1',
        targetNamespace: 'keycloak',
        targetPod: 'keycloak-0',
        targetIp: '10.244.0.15',
      }),
    ];
    const records = aggregateHubbleFlows(flows);
    assert.equal(records.length, 3);
    // Window is 10s (earliest to latest). Group of 2 → 0.2 pps; single → 0.1 pps.
    assert.equal(records[0]?.packetRate, 0.2);
    assert.equal(records[1]?.packetRate, 0.2);
    assert.equal(records[2]?.packetRate, 0.1);
  });

  it('reports throughput and latency as null — Hubble flow records cannot measure them', () => {
    const records = aggregateHubbleFlows([mkFlow()]);
    assert.equal(records[0]?.throughputKbps, null);
    assert.equal(records[0]?.latencyMs, null);
  });

  it('maps verdicts and TCP flags to real statuses', () => {
    const flows = [
      mkFlow({ verdict: 'DROPPED', dropReason: 'POLICY_DENIED' }),
      mkFlow({
        verdict: 'FORWARDED',
        tcpFlags: { syn: true, ack: false },
        sourcePod: 'scanner',
        sourceNamespace: 'default',
      }),
      mkFlow({ verdict: 'ERROR' }),
    ];
    const records = aggregateHubbleFlows(flows);
    assert.equal(records[0]?.status, 'DROPPED');
    assert.equal(records[0]?.dropReason, 'POLICY_DENIED');
    assert.equal(records[1]?.status, 'SYN_SENT');
    assert.equal(records[2]?.status, 'RESET');
  });

  it('maps protocols from L7 type and well-known ports', () => {
    const flows = [
      mkFlow({ l7Type: 'DNS', dnsQuery: 'x', port: 53, l4Protocol: 'UDP', tcpFlags: undefined }),
      mkFlow({ l7Type: 'HTTP', httpProtocol: 'HTTP/2', port: 8080 }),
      mkFlow({ port: 6379, tcpFlags: { syn: true, ack: true } }),
      mkFlow({ port: 12345, l4Protocol: 'UDP', tcpFlags: undefined }),
    ];
    const records = aggregateHubbleFlows(flows);
    assert.deepEqual(
      records.map((r) => r.protocol),
      ['DNS', 'HTTP/2', 'Redis', 'UDP']
    );
  });

  it('returns an empty list when no flows were observed', () => {
    assert.deepEqual(aggregateHubbleFlows([]), []);
  });
});

describe('parseCoreDnsMetrics', () => {
  it('parses counts, success rate, mean latency and p95 from CoreDNS metrics', () => {
    const parsed = parseCoreDnsMetrics(COREDNS_METRICS);
    assert.ok(parsed);
    assert.equal(parsed.totalQueries, 1000);
    assert.equal(parsed.successRate, 90);
    assert.equal(parsed.nxdomainCount, 90);
    assert.equal(parsed.servfailCount, 10);
    assert.equal(parsed.avgLatencyMs, 0.5);
    assert.equal(parsed.p95LatencyMs, 1);
  });

  it('accepts the legacy coredns_dns_request_count_total name', () => {
    const parsed = parseCoreDnsMetrics(
      'coredns_dns_request_count_total{rcode="NOERROR"} 42\n' +
        'coredns_dns_request_count_total{rcode="NXDOMAIN"} 8\n'
    );
    assert.ok(parsed);
    assert.equal(parsed.totalQueries, 50);
    assert.equal(parsed.successRate, 84);
    assert.equal(parsed.nxdomainCount, 8);
    assert.equal(parsed.avgLatencyMs, null);
    assert.equal(parsed.p95LatencyMs, null);
  });

  it('returns null when the text carries no CoreDNS metrics', () => {
    assert.equal(parseCoreDnsMetrics('some unrelated text\n'), null);
    assert.equal(parseCoreDnsMetrics(''), null);
  });
});

describe('aggregateDnsDomains', () => {
  it('counts queries per domain with the dominant rcode and null latency', () => {
    const flows = [
      mkFlow({ l7Type: 'DNS', dnsQuery: 'a.example.com', dnsRcode: 'NOERROR', port: 53 }),
      mkFlow({ l7Type: 'DNS', dnsQuery: 'a.example.com', dnsRcode: 'NOERROR', port: 53 }),
      mkFlow({ l7Type: 'DNS', dnsQuery: 'b.example.com', dnsRcode: 'NXDOMAIN', port: 53 }),
    ];
    const domains = aggregateDnsDomains(flows);
    assert.equal(domains.length, 2);
    assert.deepEqual(domains[0], { domain: 'a.example.com', count: 2, latencyMs: null, status: 'NOERROR' });
    assert.deepEqual(domains[1], { domain: 'b.example.com', count: 1, latencyMs: null, status: 'NXDOMAIN' });
  });
});

describe('captureLiveFlows', () => {
  it('returns real records from the observed flows (no hardcoded pods)', async () => {
    const records = await captureLiveFlows(undefined, {
      observeFlows: async () => [mkFlow(), mkFlow({ sourcePod: 'other-pod' })],
    });
    assert.equal(records.length, 2);
    assert.deepEqual(
      records.map((r) => r.sourcePod),
      ['nextcloud-app-abc', 'other-pod']
    );
    assert.ok(records.every((r) => r.id.startsWith('hubble-')));
  });

  it('forwards the namespace filter to the observer', async () => {
    let seen: unknown;
    await captureLiveFlows('postgres', {
      observeFlows: async (opts) => {
        seen = opts;
        return [];
      },
    });
    assert.deepEqual(seen, { namespace: 'postgres' });
  });

  it('propagates ClusterUnavailableError instead of fabricating flows', async () => {
    await assert.rejects(
      captureLiveFlows(undefined, {
        observeFlows: async () => {
          throw new ClusterUnavailableError();
        },
      }),
      ClusterUnavailableError
    );
  });
});

describe('getDnsTelemetry', () => {
  const dnsFlows: HubbleFlow[] = [
    mkFlow({ l7Type: 'DNS', dnsQuery: 'a.example.com', dnsRcode: 'NOERROR', port: 53, l4Protocol: 'UDP', tcpFlags: undefined }),
    mkFlow({ l7Type: 'DNS', dnsQuery: 'a.example.com', dnsRcode: 'NOERROR', port: 53, l4Protocol: 'UDP', tcpFlags: undefined }),
    mkFlow({ l7Type: 'DNS', dnsQuery: 'b.example.com', dnsRcode: 'NXDOMAIN', port: 53, l4Protocol: 'UDP', tcpFlags: undefined }),
  ];

  it('prefers CoreDNS metrics for aggregates and uses Hubble flows for domains', async () => {
    const telemetry = await getDnsTelemetry({
      observeFlows: async () => dnsFlows,
      runKubectl: async () => okResult(COREDNS_METRICS),
    });
    assert.equal(telemetry.totalQueries, 1000);
    assert.equal(telemetry.successRate, 90);
    assert.equal(telemetry.nxdomainCount, 90);
    assert.equal(telemetry.servfailCount, 10);
    assert.equal(telemetry.avgLatencyMs, 0.5);
    assert.equal(telemetry.p95LatencyMs, 1);
    assert.equal(telemetry.topDomains.length, 2);
    assert.equal(telemetry.topDomains[0]?.domain, 'a.example.com');
    assert.equal(telemetry.topDomains[0]?.count, 2);
  });

  it('falls back to Hubble-derived aggregates when CoreDNS metrics are unreachable', async () => {
    const telemetry = await getDnsTelemetry({
      observeFlows: async () => dnsFlows,
      runKubectl: async () => failResult('connection refused'),
    });
    assert.equal(telemetry.totalQueries, 3);
    assert.equal(telemetry.successRate, 66.7);
    assert.equal(telemetry.nxdomainCount, 1);
    assert.equal(telemetry.servfailCount, 0);
    assert.equal(telemetry.avgLatencyMs, null);
    assert.equal(telemetry.p95LatencyMs, null);
  });

  it('returns honest zeros when no DNS flows were observed and CoreDNS is unreachable', async () => {
    const telemetry = await getDnsTelemetry({
      observeFlows: async () => [],
      runKubectl: async () => failResult('connection refused'),
    });
    assert.equal(telemetry.totalQueries, 0);
    assert.equal(telemetry.nxdomainCount, 0);
    assert.deepEqual(telemetry.topDomains, []);
  });

  it('throws ClusterUnavailableError when the cluster is down', async () => {
    await assert.rejects(
      getDnsTelemetry({
        observeFlows: async () => {
          throw new ClusterUnavailableError();
        },
      }),
      ClusterUnavailableError
    );
  });
});
