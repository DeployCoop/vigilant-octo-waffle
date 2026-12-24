'use client';

import { useState, useEffect } from 'react';
import {
  AlertTriangle,
  Lock,
  Key,
  RefreshCw,
  ArrowRight,
} from 'lucide-react';
import { apiErrorMessage } from '@/lib/envelope';

interface WorkloadIdentity {
  podName: string;
  namespace: string;
  serviceAccount: string;
  spiffeId: string;
  certSerial: string;
  issuer: string;
  validFrom: string;
  validTo: string;
  daysUntilExpiration: number;
  status: 'VALID' | 'EXPIRING_SOON' | 'EXPIRED';
}

interface TlsConnectionLink {
  id: string;
  sourceWorkload: string;
  sourceNamespace: string;
  targetWorkload: string;
  targetNamespace: string;
  port: number;
  protocol: string;
  tlsMode: 'STRICT_MTLS' | 'PERMISSIVE_TLS' | 'PLAINTEXT';
  /** Null: no cipher suite is observable from Services/Endpoints/policy CRs. */
  cipherSuite: string | null;
  /** Null: no handshake latency is observable from Services/Endpoints/policy CRs. */
  latencyMs: number | null;
}

export default function MeshSecurityPage() {
  const [identities, setIdentities] = useState<WorkloadIdentity[]>([]);
  const [links, setLinks] = useState<TlsConnectionLink[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [enforcingNs, setEnforcingNs] = useState('');
  const [enforcing, setEnforcing] = useState(false);
  const [actionMessage, setActionMessage] = useState<string | null>(null);

  // Namespaces actually observed on the cluster — the enforce target
  // comes from live data, never a hardcoded namespace list. Derived
  // during render (no setState-in-effect): when the stored choice is
  // not among the observed namespaces, the first observed one wins.
  const knownNamespaces = [
    ...new Set([
      ...identities.map((i) => i.namespace),
      ...links.map((l) => l.sourceNamespace),
      ...links.map((l) => l.targetNamespace),
    ]),
  ].sort();
  const selectedNs =
    knownNamespaces.length > 0
      ? knownNamespaces.includes(enforcingNs)
        ? enforcingNs
        : (knownNamespaces[0] ?? enforcingNs)
      : enforcingNs;

  const fetchMeshData = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch('/api/mesh');
      const data = await res.json();
      if (!res.ok || data.error) throw new Error(apiErrorMessage(data));
      setIdentities(data.identities || []);
      setLinks(data.links || []);
    } catch (err) {
      console.error('Failed to load mesh security data:', err);
      setError(err instanceof Error ? err.message : 'Request failed');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchMeshData();
  }, []);

  const handleEnforceStrict = async (namespace: string) => {
    setEnforcing(true);
    try {
      const res = await fetch('/api/mesh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ namespace }),
      });
      const data = await res.json();
      if (!res.ok || data.error) throw new Error(apiErrorMessage(data));
      if (data.success) {
        setError(null);
        setActionMessage(data.message);
        fetchMeshData();
      } else {
        setError(apiErrorMessage(data, typeof data.message === 'string' ? data.message : 'Action failed'));
      }
    } catch (err) {
      console.error('Enforce strict mTLS failed:', err);
      setError(err instanceof Error ? err.message : 'Request failed');
    } finally {
      setEnforcing(false);
    }
  };

  return (
    <div className="p-8 max-w-7xl mx-auto space-y-8">
      {error && (
        <div className="flex items-center space-x-2 px-4 py-3 bg-rose-950/50 border border-rose-800 rounded text-rose-300 text-sm">
          <AlertTriangle className="w-4 h-4 text-rose-500 shrink-0" />
          <span>{error}</span>
        </div>
      )}
      {/* Header */}
      <div className="flex flex-col md:flex-row justify-between items-start md:items-center gap-4 border-b border-slate-800 pb-6">
        <div className="flex items-center space-x-3">
          <span className="p-2.5 bg-emerald-500/10 text-emerald-400 rounded-xl border border-emerald-500/20">
            <Lock className="w-6 h-6" />
          </span>
          <div>
            <h1 className="text-2xl font-bold text-slate-100">OctoMesh: SPIFFE Identity & mTLS Inspector</h1>
            <p className="text-sm text-slate-400">
              Live workload SPIFFE identities from cert-manager certificates, x509 certificate expiry radar, and strict mutual TLS topology from real Services and Cilium policies
            </p>
          </div>
        </div>

        <button
          onClick={fetchMeshData}
          disabled={loading}
          className="flex items-center space-x-2 px-3.5 py-2 bg-slate-900 hover:bg-slate-800 text-slate-300 text-xs font-medium rounded-lg border border-slate-800 transition"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          <span>Refresh</span>
        </button>
      </div>

      {actionMessage && (
        <div className="p-3 bg-emerald-500/10 border border-emerald-500/20 rounded-xl text-xs text-emerald-300 flex justify-between items-center">
          <span>{actionMessage}</span>
          <button onClick={() => setActionMessage(null)} className="text-slate-400 hover:text-slate-200">✕</button>
        </div>
      )}

      {/* Overview Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-4 gap-4">
        <div className="bg-slate-900/60 border border-slate-800 p-5 rounded-xl">
          <div className="text-xs text-slate-400 mb-1">Authenticated SPIFFE Identities</div>
          <div className="text-2xl font-bold text-emerald-400">{identities.length} Workloads</div>
          <div className="text-[11px] text-slate-500 mt-1">cert-manager + Cilium identities</div>
        </div>

        <div className="bg-slate-900/60 border border-slate-800 p-5 rounded-xl">
          <div className="text-xs text-slate-400 mb-1">Strict mTLS Links</div>
          <div className="text-2xl font-bold text-sky-400">
            {links.filter((l) => l.tlsMode === 'STRICT_MTLS').length} / {links.length}
          </div>
          <div className="text-[11px] text-slate-500 mt-1">Wire encryption enforced</div>
        </div>

        <div className="bg-slate-900/60 border border-slate-800 p-5 rounded-xl">
          <div className="text-xs text-slate-400 mb-1">Plaintext Warning Channels</div>
          <div className="text-2xl font-bold text-rose-400">
            {links.filter((l) => l.tlsMode === 'PLAINTEXT').length} Unencrypted
          </div>
          <div className="text-[11px] text-slate-500 mt-1">Zero-Trust non-compliant</div>
        </div>

        <div className="bg-slate-900/60 border border-slate-800 p-5 rounded-xl">
          <div className="text-xs text-slate-400 mb-1">Cert Rotation Health</div>
          <div className="text-2xl font-bold text-slate-100">
            {identities.filter((i) => i.status === 'EXPIRING_SOON').length} Expiring Soon
          </div>
          <div className="text-[11px] text-slate-500 mt-1">Live certificate expiry</div>
        </div>
      </div>

      {/* Visual mTLS Communication Links */}
      <div className="space-y-3">
        <div className="flex justify-between items-center">
          <h2 className="text-xs font-semibold text-slate-400 uppercase tracking-wider">
            Inter-Workload Transport Encryption & Cipher Topology
          </h2>
          <div className="flex items-center space-x-2 text-xs">
            {knownNamespaces.length > 0 ? (
              <select
                value={selectedNs}
                onChange={(e) => setEnforcingNs(e.target.value)}
                className="bg-slate-900 border border-slate-800 text-slate-200 rounded px-2.5 py-1 text-xs outline-none"
              >
                {knownNamespaces.map((ns) => (
                  <option key={ns} value={ns}>
                    Enforce on &apos;{ns}&apos;
                  </option>
                ))}
              </select>
            ) : (
              <input
                value={enforcingNs}
                onChange={(e) => setEnforcingNs(e.target.value)}
                placeholder="namespace"
                className="bg-slate-900 border border-slate-800 text-slate-200 rounded px-2.5 py-1 text-xs outline-none"
              />
            )}
            <button
              onClick={() => handleEnforceStrict(selectedNs)}
              disabled={enforcing || !selectedNs}
              className="px-3 py-1 bg-emerald-600 hover:bg-emerald-500 text-white rounded text-xs font-medium transition disabled:opacity-50"
            >
              Enforce Strict mTLS
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {!loading && links.length === 0 && (
            <div className="md:col-span-2 p-4 bg-slate-900/40 border border-slate-800 rounded-xl text-xs text-slate-400">
              No mesh service edges observed on this cluster — no Service currently has backing pods, or no Cilium policies are in place.
            </div>
          )}
          {links.map((link) => {
            const isStrict = link.tlsMode === 'STRICT_MTLS';
            const isPlaintext = link.tlsMode === 'PLAINTEXT';

            return (
              <div
                key={link.id}
                className={`p-5 rounded-2xl border transition space-y-3 ${
                  isStrict
                    ? 'bg-slate-900/40 border-slate-800'
                    : isPlaintext
                    ? 'bg-rose-950/20 border-rose-500/40'
                    : 'bg-amber-950/20 border-amber-500/40'
                }`}
              >
                <div className="flex justify-between items-center">
                  <div className="flex items-center space-x-2 font-mono text-xs">
                    <span className="text-slate-200 font-semibold">{link.sourceWorkload}</span>
                    <ArrowRight className="w-3.5 h-3.5 text-slate-500" />
                    <span className="text-slate-200 font-semibold">{link.targetWorkload}</span>
                  </div>

                  <span
                    className={`inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-bold border ${
                      isStrict
                        ? 'bg-emerald-500/10 text-emerald-400 border-emerald-500/30'
                        : isPlaintext
                        ? 'bg-rose-500/10 text-rose-400 border-rose-500/30'
                        : 'bg-amber-500/10 text-amber-400 border-amber-500/30'
                    }`}
                  >
                    {link.tlsMode}
                  </span>
                </div>

                <div className="p-3 bg-slate-950/80 rounded-xl border border-slate-800/80 space-y-1 text-[11px] font-mono">
                  <div className="flex justify-between text-slate-400">
                    <span>Target Port & Protocol:</span>
                    <span className="text-slate-200">{link.port} / {link.protocol}</span>
                  </div>
                  <div className="flex justify-between text-slate-400">
                    <span>Cipher Suite:</span>
                    <span className={link.cipherSuite === null ? 'text-slate-500' : isPlaintext ? 'text-rose-400' : 'text-emerald-400'}>{link.cipherSuite ?? '—'}</span>
                  </div>
                  <div className="flex justify-between text-slate-400">
                    <span>Handshake Latency:</span>
                    <span className="text-slate-300">{link.latencyMs === null ? '—' : `${link.latencyMs} ms`}</span>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* SPIFFE Workload Identities Registry */}
      <div className="bg-slate-900/40 border border-slate-800 rounded-xl overflow-hidden">
        <div className="p-4 border-b border-slate-800 flex justify-between items-center">
          <div className="flex items-center space-x-2">
            <Key className="w-4 h-4 text-emerald-400" />
            <h2 className="text-sm font-semibold text-slate-200">Workload SPIFFE Cryptographic Identities</h2>
          </div>
          <span className="text-xs text-slate-500 font-mono">spiffe://cluster.local</span>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="bg-slate-950/60 text-slate-400 uppercase tracking-wider border-b border-slate-800 font-medium">
              <tr>
                <th className="px-4 py-3">Pod Workload</th>
                <th className="px-4 py-3">SPIFFE ID URI</th>
                <th className="px-4 py-3">Cert Serial</th>
                <th className="px-4 py-3">Issuer Authority</th>
                <th className="px-4 py-3">TTL Validity</th>
                <th className="px-4 py-3 text-right">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/60">
              {!loading && identities.length === 0 && (
                <tr>
                  <td colSpan={6} className="px-4 py-6 text-center text-slate-500">
                    No workload identities observed — no pod currently pairs a Cilium identity with a cert-manager-backed secret.
                  </td>
                </tr>
              )}
              {identities.map((id) => {
                const isExpiring = id.status === 'EXPIRING_SOON';
                const isExpired = id.status === 'EXPIRED';
                return (
                  <tr key={id.podName} className="hover:bg-slate-900/40 transition">
                    <td className="px-4 py-3 font-mono font-medium text-slate-200">{id.podName}</td>
                    <td className="px-4 py-3 font-mono text-[11px] text-sky-400">{id.spiffeId}</td>
                    <td className="px-4 py-3 font-mono text-slate-400 text-[11px]">{id.certSerial}</td>
                    <td className="px-4 py-3 text-slate-400">{id.issuer}</td>
                    <td className="px-4 py-3 font-mono">
                      <span className={isExpired ? 'text-rose-400 font-bold' : isExpiring ? 'text-amber-400 font-bold' : 'text-slate-300'}>
                        {id.daysUntilExpiration} days
                      </span>
                    </td>
                    <td className="px-4 py-3 text-right">
                      <span
                        className={`inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-medium border ${
                          isExpired
                            ? 'bg-rose-500/10 text-rose-400 border-rose-500/30'
                            : isExpiring
                              ? 'bg-amber-500/10 text-amber-400 border-amber-500/30'
                              : 'bg-emerald-500/10 text-emerald-400 border-emerald-500/30'
                        }`}
                      >
                        {id.status}
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
