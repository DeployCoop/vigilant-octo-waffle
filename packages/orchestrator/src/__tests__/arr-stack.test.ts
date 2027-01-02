import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as path from 'node:path';
import { buildArrStackStages, ARR_NFS_STORAGE_CLASS } from '../waffle/arr-stack.js';
import { findProjectRoot } from '../config.js';
import { must } from './helpers.js';

function hasHelm(): boolean {
  try {
    execFileSync('helm', ['version', '--short'], { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
}

describe('*arr stack builder hardening & enhancements', () => {
  const projectRoot = findProjectRoot();

  it('applies all 5 live-render bug fixes by default', () => {
    const stages = buildArrStackStages({
      variant: 'nfs',
      dataStorageClass: ARR_NFS_STORAGE_CLASS,
    });
    assert.strictEqual(stages.length, 5);
    const totalSteps = stages.reduce((acc, s) => acc + s.steps.length, 0);
    assert.strictEqual(totalSteps, 11);

    const stage20 = must(stages.find((s) => s.id === '20-indexers-download'));
    assert.strictEqual(stage20.mode, 'series');

    const prowlarr = must(stage20.steps.find((s) => s.id === 'prowlarr'));
    assert.strictEqual(prowlarr.set?.['defaultPodOptions.securityContext.fsGroup'], 1000);
    assert.strictEqual(
      prowlarr.set?.['defaultPodOptions.securityContext.fsGroupChangePolicy'],
      'OnRootMismatch',
    );
    assert.strictEqual(
      prowlarr.set?.['controllers.main.containers.main.securityContext.runAsNonRoot'],
      true,
    );

    const qb = must(stage20.steps.find((s) => s.id === 'qbittorrent'));
    assert.strictEqual(qb.set?.['persistence.data.advancedMounts.main.main[0].path'], '/data');
    assert.strictEqual(
      qb.set?.['persistence.tun.advancedMounts.main.gluetun[0].path'],
      '/dev/net/tun',
    );
    assert.strictEqual(
      qb.set?.['controllers.main.containers.gluetun.env.FIREWALL_INPUT_PORTS'],
      '8080',
    );
    assert.strictEqual(
      qb.set?.['controllers.main.containers.gluetun.securityContext.allowPrivilegeEscalation'],
      false,
    );
    assert.strictEqual(
      qb.set?.['controllers.main.containers.gluetun.securityContext.capabilities.drop[0]'],
      'ALL',
    );

    const stage30 = must(stages.find((s) => s.id === '30-managers'));
    const recyclarr = must(stage30.steps.find((s) => s.id === 'recyclarr'));
    assert.strictEqual(recyclarr.set?.['controllers.main.containers.main.args[0]'], 'sync');
    assert.strictEqual(
      recyclarr.set?.['controllers.main.containers.main.securityContext.runAsNonRoot'],
      true,
    );

    const stage40 = must(stages.find((s) => s.id === '40-requests-playback'));
    const seerr = must(stage40.steps.find((s) => s.id === 'seerr'));
    assert.strictEqual(seerr.set?.['fullnameOverride'], 'seerr');
    assert.strictEqual(seerr.set?.['serviceAccount.automount'], false);

    const jellyfin = must(stage40.steps.find((s) => s.id === 'jellyfin'));
    assert.strictEqual(
      jellyfin.set?.['controllers.main.containers.main.securityContext.runAsNonRoot'],
      undefined,
    );
    assert.strictEqual(
      jellyfin.set?.['controllers.main.containers.main.securityContext.allowPrivilegeEscalation'],
      false,
    );
  });

  it('supports vpnEnabled: false, gluetunOutboundSubnets, optional apps, and Authelia ingress', () => {
    const noVpn = buildArrStackStages({
      variant: 'nfs',
      dataStorageClass: ARR_NFS_STORAGE_CLASS,
      vpnEnabled: false,
    });
    const qbNoVpn = must(
      must(noVpn.find((s) => s.id === '20-indexers-download')).steps.find(
        (s) => s.id === 'qbittorrent',
      ),
    );
    assert.strictEqual(qbNoVpn.keys, undefined);
    assert.strictEqual(
      qbNoVpn.set?.['controllers.main.containers.gluetun.image.repository'],
      undefined,
    );

    const full = buildArrStackStages({
      variant: 'nfs',
      dataStorageClass: ARR_NFS_STORAGE_CLASS,
      gluetunOutboundSubnets: '10.0.0.0/8,192.168.1.0/24',
      includeFlaresolverr: true,
      includeSabnzbd: true,
      includeReadarr: true,
      ingress: {
        domain: 'lab.internal',
        clusterIssuer: 'mkcert-issuer',
        autheliaAuthRequest: true,
      },
    });
    const stage20 = must(full.find((s) => s.id === '20-indexers-download'));
    assert.ok(stage20.steps.some((s) => s.id === 'flaresolverr'));
    assert.ok(stage20.steps.some((s) => s.id === 'sabnzbd'));
    const qb = must(stage20.steps.find((s) => s.id === 'qbittorrent'));
    assert.strictEqual(
      qb.set?.['controllers.main.containers.gluetun.env.FIREWALL_OUTBOUND_SUBNETS'],
      '10.0.0.0/8,192.168.1.0/24',
    );
    const prowlarr = must(stage20.steps.find((s) => s.id === 'prowlarr'));
    assert.strictEqual(
      prowlarr.set?.['ingress.main.annotations.nginx\\.ingress\\.kubernetes\\.io/auth-url'],
      'http://authelia.authelia.svc.cluster.local/api/authz/auth-request',
    );

    const stage30 = must(full.find((s) => s.id === '30-managers'));
    assert.ok(stage30.steps.some((s) => s.id === 'readarr'));

    const stage40 = must(full.find((s) => s.id === '40-requests-playback'));
    const jellyfin = must(stage40.steps.find((s) => s.id === 'jellyfin'));
    assert.strictEqual(
      jellyfin.set?.['ingress.main.annotations.nginx\\.ingress\\.kubernetes\\.io/auth-url'],
      undefined,
    );
    const seerr = must(stage40.steps.find((s) => s.id === 'seerr'));
    assert.strictEqual(seerr.set?.['ingress.enabled'], true);
    assert.strictEqual(
      seerr.set?.['ingress.annotations.nginx\\.ingress\\.kubernetes\\.io/auth-url'],
      undefined,
    );
  });

  it('renders enhanced local *arr and media charts cleanly', { skip: !hasHelm() }, () => {
    const readarr = execFileSync(
      'helm',
      [
        'template',
        'readarr',
        path.join(projectRoot, 'charts', 'readarr'),
        '--set',
        'mediaPersistence.enabled=true',
        '--set',
        'mediaPersistence.existingClaim=prowlarr-data',
      ],
      { encoding: 'utf-8' },
    );
    assert.ok(readarr.includes('claimName: prowlarr-data'));
    assert.ok(readarr.includes('tcpSocket:'));

    const flaresolverr = execFileSync(
      'helm',
      ['template', 'flaresolverr', path.join(projectRoot, 'charts', 'flaresolverr')],
      { encoding: 'utf-8' },
    );
    assert.ok(flaresolverr.includes('path: /health'));

    const homarr = execFileSync(
      'helm',
      [
        'template',
        'homarr',
        path.join(projectRoot, 'charts', 'homarr'),
        '--set',
        'existingSecret=homarr-secrets',
      ],
      { encoding: 'utf-8' },
    );
    assert.ok(homarr.includes('name: SECRET_ENCRYPTION_KEY'));
    assert.ok(homarr.includes('name: homarr-secrets'));
  });
});
