/**
 * Hubble client tests (Phase 2, eBPF studio).
 *
 * The client is the only thing standing between the eBPF page and
 * fabricated flows: every failure mode must throw or return an honest
 * empty list, never seeded rows. Tests mock the run seam and the
 * K8sClient seams — no cluster, no hubble binary, no task records.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  ensureHubbleRelayRunning,
  observeHubbleFlows,
  parseHubbleFlowLine,
  HUBBLE_INSTALL_HINT,
  HUBBLE_CLI_MISSING_HINT,
  type HubbleClientDeps,
} from '../hubble.js';
import { ClusterUnavailableError } from '../errors.js';
import type { CommandWaitResult } from '../executor.js';
import type { PodInfo } from '../k8s.js';
import { must } from './helpers.js';

function okResult(stdout: string): CommandWaitResult {
  return { code: 0, status: 'completed', logs: [], stdout, stderr: '', taskId: 'test-ok' };
}

function failResult(stderr: string): CommandWaitResult {
  return { code: 1, status: 'failed', logs: [], stdout: '', stderr, taskId: 'test-fail' };
}

function pod(name: string, status = 'Running'): PodInfo {
  return {
    name,
    namespace: 'kube-system',
    status,
    ready: '1/1',
    restarts: 0,
    age: '2d',
    ip: '10.244.0.1',
    node: 'node-1',
    containers: [],
  };
}

function flowLine(overrides: Record<string, unknown> = {}): string {
  const flow = {
    time: '2026-12-03T15:00:00Z',
    verdict: 'FORWARDED',
    source: { namespace: 'nextcloud', pod_name: 'nextcloud-app-abc' },
    destination: { namespace: 'postgres', pod_name: 'postgres-postgresql-0' },
    IP: { source: '10.244.0.18', destination: '10.244.0.22', ipVersion: 'IPv4' },
    l4: { TCP: { source_port: 45678, destination_port: 5432, flags: { SYN: true, ACK: true } } },
    ...overrides,
  };
  return JSON.stringify({ flow });
}

describe('parseHubbleFlowLine', () => {
  it('parses a TCP flow with protocol and verdict', () => {
    const flow = parseHubbleFlowLine(flowLine());
    assert.ok(flow);
    assert.equal(flow.sourcePod, 'nextcloud-app-abc');
    assert.equal(flow.targetPod, 'postgres-postgresql-0');
    assert.equal(flow.port, 5432);
    assert.equal(flow.verdict, 'FORWARDED');
    assert.equal(flow.isReply, false);
    assert.equal(flow.l4Protocol, 'TCP');
    assert.deepEqual(flow.tcpFlags, { syn: true, ack: true, rst: undefined, fin: undefined });
  });

  it('parses a DNS flow with query and rcode', () => {
    const flow = parseHubbleFlowLine(
      flowLine({
        l7: { type: 'DNS', dns: { query: 'postgres.postgres.svc.cluster.local', rcode: 'NOERROR' } },
        l4: { UDP: { source_port: 45678, destination_port: 53 } },
      })
    );
    assert.ok(flow);
    assert.equal(flow.dnsQuery, 'postgres.postgres.svc.cluster.local');
    assert.equal(flow.dnsRcode, 'NOERROR');
    assert.equal(flow.l7Type, 'DNS');
    assert.equal(flow.l4Protocol, 'UDP');
  });

  it('keeps a DROPPED verdict with its drop reason verbatim', () => {
    const flow = parseHubbleFlowLine(
      flowLine({ verdict: 'DROPPED', drop_reason_desc: 'POLICY_DENIED' })
    );
    assert.ok(flow);
    assert.equal(flow.verdict, 'DROPPED');
    assert.equal(flow.dropReason, 'POLICY_DENIED');
  });

  it('returns null for malformed JSON and non-flow lines', () => {
    assert.equal(parseHubbleFlowLine('not json'), null);
    assert.equal(parseHubbleFlowLine(''), null);
    assert.equal(parseHubbleFlowLine(JSON.stringify({ notFlow: true })), null);
    assert.equal(parseHubbleFlowLine(JSON.stringify({ flow: null })), null);
  });
});

describe('ensureHubbleRelayRunning', () => {
  it('throws ClusterUnavailableError when the cluster is down', async () => {
    const deps: HubbleClientDeps = { probeCluster: async () => false };
    await assert.rejects(ensureHubbleRelayRunning(deps), ClusterUnavailableError);
  });

  it('throws ClusterUnavailableError with the install hint when no relay pod is Running', async () => {
    const deps: HubbleClientDeps = {
      probeCluster: async () => true,
      listPods: async () => [pod('cilium-abc'), pod('hubble-relay-xyz', 'Pending')],
    };
    await assert.rejects(
      ensureHubbleRelayRunning(deps),
      (err: Error) => {
        assert.ok(err instanceof ClusterUnavailableError);
        assert.ok(err.message.includes(HUBBLE_INSTALL_HINT.slice(0, 40)));
        return true;
      }
    );
  });

  it('returns the count of Running relay pods', async () => {
    const deps: HubbleClientDeps = {
      probeCluster: async () => true,
      listPods: async () => [pod('hubble-relay-a'), pod('hubble-relay-b'), pod('cilium-c')],
    };
    assert.equal(await ensureHubbleRelayRunning(deps), 2);
  });
});

describe('observeHubbleFlows', () => {
  const relayPods: HubbleClientDeps = {
    probeCluster: async () => true,
    listPods: async () => [pod('hubble-relay-a')],
    getServiceClusterIP: async () => '10.96.0.50',
  };

  it('observes flows from the discovered ClusterIP with a read-only observe call', async () => {
    const calls: string[][] = [];
    const deps: HubbleClientDeps = {
      ...relayPods,
      run: async (_cmd, args, options) => {
        calls.push(args);
        assert.equal(options.persist, false);
        return okResult(`${flowLine()}\n${flowLine({ verdict: 'DROPPED', drop_reason_desc: 'POLICY_DENIED' })}\n`);
      },
    };
    const flows = await observeHubbleFlows({}, deps);
    assert.equal(flows.length, 2);
    assert.equal(flows[1]?.verdict, 'DROPPED');
    assert.deepEqual(calls[0]?.slice(0, 7), [
      'observe',
      '--server',
      '10.96.0.50:80',
      '--output',
      'json',
      '--last',
      '500',
    ]);
    assert.ok(must(calls[0]).includes('--request-timeout'));
  });

  it('passes namespace and protocol filters to the CLI', async () => {
    let seen: string[] = [];
    const deps: HubbleClientDeps = {
      ...relayPods,
      run: async (_cmd, args) => {
        seen = args;
        return okResult('');
      },
    };
    await observeHubbleFlows({ namespace: 'nextcloud', protocol: 'dns' }, deps);
    assert.ok(seen.includes('--namespace'));
    assert.ok(seen.includes('nextcloud'));
    assert.ok(seen.includes('--protocol'));
    assert.ok(seen.includes('dns'));
  });

  it('falls back to the localhost port-forward when the ClusterIP is unreachable', async () => {
    const servers: string[] = [];
    const deps: HubbleClientDeps = {
      ...relayPods,
      run: async (_cmd, args) => {
        const server = args[args.indexOf('--server') + 1] ?? '';
        servers.push(server);
        if (server === '10.96.0.50:80') return failResult('connection refused');
        return okResult(`${flowLine()}\n`);
      },
    };
    const flows = await observeHubbleFlows({}, deps);
    assert.equal(flows.length, 1);
    assert.deepEqual(servers, ['10.96.0.50:80', 'localhost:4245']);
  });

  it('throws ClusterUnavailableError when no relay server answers', async () => {
    const deps: HubbleClientDeps = {
      ...relayPods,
      run: async () => failResult('connection refused'),
    };
    await assert.rejects(observeHubbleFlows({}, deps), ClusterUnavailableError);
  });

  it('throws a plain Error with the install hint when the hubble CLI is missing', async () => {
    const deps: HubbleClientDeps = {
      ...relayPods,
      run: async () => {
        throw new Error('spawn hubble ENOENT');
      },
    };
    await assert.rejects(
      observeHubbleFlows({}, deps),
      (err: Error) => {
        assert.ok(!(err instanceof ClusterUnavailableError));
        assert.ok(err.message.includes(HUBBLE_CLI_MISSING_HINT.slice(0, 40)));
        return true;
      }
    );
  });

  it('skips malformed lines but fails closed when nothing parses', async () => {
    const okDeps: HubbleClientDeps = {
      ...relayPods,
      run: async () => okResult(`garbage\n${flowLine()}\nmore garbage\n`),
    };
    const flows = await observeHubbleFlows({}, okDeps);
    assert.equal(flows.length, 1);

    const badDeps: HubbleClientDeps = {
      ...relayPods,
      run: async () => okResult('garbage\nmore garbage\n'),
    };
    await assert.rejects(observeHubbleFlows({}, badDeps), /none parsed as flow records/);
  });

  it('returns an honest empty list when the relay reports no flows', async () => {
    const deps: HubbleClientDeps = {
      ...relayPods,
      run: async () => okResult(''),
    };
    assert.deepEqual(await observeHubbleFlows({}, deps), []);
  });

  it('throws ClusterUnavailableError when the cluster is down (never fabricated)', async () => {
    const deps: HubbleClientDeps = {
      probeCluster: async () => false,
      listPods: async () => {
        throw new Error('must not be called');
      },
    };
    await assert.rejects(observeHubbleFlows({}, deps), ClusterUnavailableError);
  });
});
