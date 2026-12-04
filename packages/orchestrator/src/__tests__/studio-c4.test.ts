import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { requireFound } from '../studio-store.js';
import { ClusterUnavailableError } from '../errors.js';
import { executeSyntheticLoad } from '../keda.js';
import { calculateBurnRates } from '../slo.js';
import { deployWasmMicroservice } from '../wasm.js';
import { compareSnapshotWithLive } from '../rewind.js';
import { broadcastApplication } from '../fleet.js';
import { stubFleetDeps } from './fleet-stub.js';
import { stubRewindDeps } from './rewind-stub.js';

/** Batch C, C4: unknown ids are misses, never store[0] fallbacks. */

describe('requireFound', () => {
  it('returns the match and null on a miss (never the first entry)', () => {
    const items = [{ id: 'a' }, { id: 'b' }];
    assert.deepEqual(requireFound(items, (x) => x.id === 'b'), { id: 'b' });
    assert.equal(requireFound(items, (x) => x.id === 'nope'), null);
    assert.equal(requireFound([], () => true), null);
  });
});

describe('studio store[0] fallbacks (C4)', () => {
  it('keda: unknown workload is a miss only once the real CR list is known', async () => {
    // Phase 2: the unknown-workload miss is decided from the real
    // ScaledObject list — with no cluster there is no list to decide
    // from, so the call is unavailable (503), never a null from a
    // hardcoded store. (The old test asserted null here; that was the
    // fabrication.) The null-on-unknown case is pinned with stubbed
    // deps in keda.test.ts.
    await assert.rejects(
      executeSyntheticLoad({
        targetWorkload: 'no-such-workload',
        virtualUsers: 20,
        durationSeconds: 5,
        targetRps: 250,
        pattern: 'SPIKE',
      }),
      ClusterUnavailableError
    );
  });

  it('keda: known workload with no cluster is unavailable, never fabricated', async () => {
    // Phase 2: a KNOWN workload's load test needs the cluster (CRD
    // check, CR list, loader pod) — with no cluster it is unavailable
    // (503), never a synthetic loop. (The old test asserted a
    // fabricated result here; that was the fabrication.)
    await assert.rejects(
      executeSyntheticLoad({
        targetWorkload: 'nextcloud-worker',
        virtualUsers: 20,
        durationSeconds: 5,
        targetRps: 250,
        pattern: 'SPIKE',
      }),
      ClusterUnavailableError
    );
  });

  it('slo: unknown service returns null instead of keycloak burn rates', async () => {
    assert.equal(await calculateBurnRates('no-such-service'), null);
    // Phase 2: a KNOWN service's burn rates are computed live from the
    // cluster — with no cluster they are unavailable (503), never
    // fabricated from a hardcoded store. (The old test asserted a
    // hardcoded keycloak record here; that was the fabrication.)
    await assert.rejects(calculateBurnRates('slo-keycloak'), ClusterUnavailableError);
  });

  it('wasm: unknown service returns success:false with an empty manifest', async () => {
    const result = await deployWasmMicroservice('no-such-service', 'default');
    assert.equal(result.success, false);
    assert.equal(result.manifest, '');
    assert.match(result.message, /not found/);
    // Phase 2: a KNOWN service's deploy is a real cluster operation — with
    // no cluster it is unavailable (503), never a fabricated success.
    // (The old test asserted success:true here; that was the fabrication.)
    await assert.rejects(deployWasmMicroservice('wasm-rust-kv', 'default'), ClusterUnavailableError);
  });

  it('rewind: unknown snapshot returns null instead of comparing against the first snapshot', async () => {
    // Rewind is wired now (Phase 1 wave 2): the old seeded ids are
    // gone, so the compare runs against a one-app stub client via the
    // deps seam.
    const { deps } = stubRewindDeps();
    assert.equal(await compareSnapshotWithLive('no-such-snapshot', deps), null);
    const known = await compareSnapshotWithLive('argocd:nextcloud:1', deps);
    assert.ok(known);
    assert.equal(known.snapshotId, 'argocd:nextcloud:1');
    assert.ok(known.deltas.length > 0);
  });

  it('fleet: broadcasting to zero matching clusters returns success:false', async () => {
    // Fleet is wired now (Phase 1): the old seeded ids are gone, so the
    // broadcast runs against a one-context stub client via the deps seam.
    const result = await broadcastApplication('my-app', ['no-such-cluster'], stubFleetDeps());
    assert.equal(result.success, false);
    assert.deepEqual(result.deployedClusters, []);
    assert.deepEqual(result.results, []);
    const known = await broadcastApplication('my-app', ['kind-local'], stubFleetDeps());
    assert.equal(known.success, true);
    assert.equal(known.deployedClusters.length, 1);
  });
});
