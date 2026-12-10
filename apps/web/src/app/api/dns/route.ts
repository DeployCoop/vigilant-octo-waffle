import { NextResponse } from 'next/server';
import { getProjectRoot } from '@/lib/project';
import {
  loadProjectConfig,
  generateHostsBlock,
  generateBindRecords,
  generateCloudflareRecords,
  generateCoreDnsConfig,
  getWildcardDomain,
  checkEtcHosts,
  isIpv4Literal,
  K8sClient,
} from '@vow/orchestrator';
import { authorizeRequest } from '@/lib/authz';
import { apiError, routeError } from '@/lib/route-error';

export async function GET(req: Request) {
  // DNS records are generated from config; the only DNS key is dns:update.
  const denied = await authorizeRequest(req, 'dns:update');
  if (denied) return denied;

  try {
    const root = getProjectRoot();
    const config = loadProjectConfig(root);
    const domain = config.cluster.domain;

    const url = new URL(req.url);
    const ipsParam = url.searchParams.get('ips');
    const ips = ipsParam ? ipsParam.split(',').map((s) => s.trim()) : ['1.2.3.4'];

    // Batch F4 (S2-L3): `ips` used to flow unvalidated into generated
    // zone text. Every entry must be an IPv4 literal — the generators
    // emit A records, so CIDR notation (`10.0.0.0/24`) and IPv6 literals
    // are not valid rdata here either, and zone-text injection via a
    // crafted value (newlines, `;` comments) is rejected outright.
    const invalidIps = ips.filter((ip) => !isIpv4Literal(ip));
    if (invalidIps.length > 0) {
      return apiError(
        400,
        `Invalid IP address in ips: ${invalidIps.map((ip) => JSON.stringify(ip)).join(', ')} (expected IPv4 literals)`,
        { reason: 'invalid_ip' }
      );
    }

    const appDomains = config.cluster.appDomains || {};
    const extraDomains = config.cluster.extraDomains || [];
    const customDomainList = Array.from(new Set([...Object.values(appDomains), ...extraDomains])).filter(Boolean);

    const hostsBlock = generateHostsBlock(domain, '127.0.0.1', customDomainList);
    const bindBlock = generateBindRecords(domain, ips, customDomainList);
    const cloudflareBlock = generateCloudflareRecords(domain, ips, customDomainList);
    const coreDnsBlock = generateCoreDnsConfig(domain);
    const sslipDomain = getWildcardDomain('sslip', '127.0.0.1');
    const nipDomain = getWildcardDomain('nip', '127.0.0.1');
    const status = checkEtcHosts(domain, customDomainList);

    const k8s = new K8sClient();
    const [certificates, clusterIssuers] = await Promise.all([
      k8s.getCertificates().catch(() => []),
      k8s.getClusterIssuers().catch(() => []),
    ]);

    return NextResponse.json({
      domain,
      appDomains,
      sslipDomain,
      nipDomain,
      hostsBlock,
      bindBlock,
      cloudflareBlock,
      coreDnsBlock,
      status,
      certificates,
      clusterIssuers,
    });
  } catch (err) {
    return routeError(err, { route: 'GET /api/dns' });
  }
}
