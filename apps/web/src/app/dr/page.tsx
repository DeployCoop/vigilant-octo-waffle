'use client';

import { useState, useEffect } from 'react';
import {
  AlertTriangle,
  Timer,
  Play,
  CheckCircle2,
  XCircle,
  MinusCircle,
  FileText,
  RefreshCw,
} from 'lucide-react';
import { apiErrorMessage } from '@/lib/envelope';

interface DRDrillStep {
  name: string;
  durationMs: number;
  status: 'COMPLETED' | 'FAILED' | 'SKIPPED';
  detail: string;
}

interface DRDrillResult {
  drillId: string;
  scenario: string;
  executedAt: string;
  targetNamespace: string;
  rtoSeconds: number;
  rpoHours: number;
  dataIntegrityPct: number;
  slaTargetSeconds: number;
  slaGrade: 'A+' | 'A' | 'B' | 'F';
  status: 'SUCCESS' | 'FAILED' | 'DEGRADED';
  steps: DRDrillStep[];
  complianceReport: string;
}

interface DRScorecard {
  readinessScore: number;
  grade: 'A+' | 'A' | 'B' | 'F';
  lastDrillAt: string;
  averageRtoSeconds: number;
  averageRpoHours: number;
  snapshotsAvailable: number;
  recentDrills: DRDrillResult[];
}

export default function DisasterRecoveryPage() {
  const [scorecard, setScorecard] = useState<DRScorecard | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [scenario, setScenario] = useState('POSTGRES_VOLUME_CORRUPTION');
  const [drilling, setDrilling] = useState(false);
  const [currentDrill, setCurrentDrill] = useState<DRDrillResult | null>(null);

  const fetchScorecard = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch('/api/dr');
      const data = await res.json();
      if (!res.ok || data.error) throw new Error(apiErrorMessage(data));
      setScorecard(data);
      if (data.recentDrills && data.recentDrills.length > 0) {
        setCurrentDrill(data.recentDrills[0]);
      }
    } catch (err) {
      console.error('Failed to load DR scorecard:', err);
      setError(err instanceof Error ? err.message : 'Request failed');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchScorecard();
  }, []);

  const handleLaunchDrill = async () => {
    setDrilling(true);
    try {
      const res = await fetch('/api/dr', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scenario }),
      });
      const data = await res.json();
      if (!res.ok || data.error) throw new Error(apiErrorMessage(data));
      if (data.success) {
        setError(null);
        setCurrentDrill(data.drillResult);
        fetchScorecard();
      } else {
        setError(apiErrorMessage(data, typeof data.message === 'string' ? data.message : 'Action failed'));
      }
    } catch (err) {
      console.error('Drill launch failed:', err);
      setError(err instanceof Error ? err.message : 'Request failed');
    } finally {
      setDrilling(false);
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
          <span className="p-2.5 bg-rose-500/10 text-rose-400 rounded-xl border border-rose-500/20">
            <Timer className="w-6 h-6" />
          </span>
          <div>
            <h1 className="text-2xl font-bold text-slate-100">Disaster Recovery (DR) Drill & MTTR Cockpit</h1>
            <p className="text-sm text-slate-400">
              Live disaster-recovery drills: Velero backup → real fault injection → restore into a
              scratch namespace → measured RTO/RPO. Nothing here is simulated.
            </p>
          </div>
        </div>

        <button
          onClick={fetchScorecard}
          disabled={loading}
          className="flex items-center space-x-2 px-3.5 py-2 bg-slate-900 hover:bg-slate-800 text-slate-300 text-xs font-medium rounded-lg border border-slate-800 transition"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          <span>Refresh</span>
        </button>
      </div>

      {/* DR Scorecard Banners */}
      {scorecard && (
        <div className="grid grid-cols-1 sm:grid-cols-4 gap-4">
          <div className="bg-slate-900/60 border border-slate-800 p-5 rounded-xl">
            <div className="text-xs text-slate-400 mb-1">DR Readiness Rating</div>
            <div className="text-2xl font-bold text-emerald-400">Grade {scorecard.grade} ({scorecard.readinessScore}%)</div>
            <div className="text-[11px] text-slate-500 mt-1">
              {scorecard.recentDrills.length === 0
                ? 'No drills on record'
                : `Based on ${scorecard.recentDrills.length} drill(s)`}
            </div>
          </div>

          <div className="bg-slate-900/60 border border-slate-800 p-5 rounded-xl">
            <div className="text-xs text-slate-400 mb-1">Mean RTO (Time to Recovery)</div>
            <div className="text-2xl font-bold text-sky-400">
              {scorecard.recentDrills.length === 0 ? '—' : `${scorecard.averageRtoSeconds}s`}
            </div>
            <div className="text-[11px] text-emerald-400 mt-1">SLA Target: &lt;60.0s</div>
          </div>

          <div className="bg-slate-900/60 border border-slate-800 p-5 rounded-xl">
            <div className="text-xs text-slate-400 mb-1">Mean RPO (Data Age)</div>
            <div className="text-2xl font-bold text-slate-100">
              {scorecard.recentDrills.length === 0 ? '—' : `${scorecard.averageRpoHours} hrs`}
            </div>
            <div className="text-[11px] text-slate-500 mt-1">Age of the backup at restore</div>
          </div>

          <div className="bg-slate-900/60 border border-slate-800 p-5 rounded-xl">
            <div className="text-xs text-slate-400 mb-1">Velero Backups</div>
            <div className="text-2xl font-bold text-slate-100">{scorecard.snapshotsAvailable} Backups</div>
            <div className="text-[11px] text-slate-500 mt-1">Backups in namespace velero</div>
          </div>
        </div>
      )}

      {/* Drill Launch Cockpit */}
      <div className="bg-slate-900/40 border border-slate-800 rounded-xl p-6 space-y-5">
        <div className="flex items-center space-x-2">
          <Play className="w-4 h-4 text-rose-400" />
          <h2 className="text-sm font-semibold text-slate-200">Execute Controlled Disaster Recovery Drill</h2>
        </div>
        <p className="text-xs text-slate-400">
          Inject a controlled failure scenario into target persistent storage or namespaces, trigger automated backup restore, and benchmark recovery timing.
        </p>
        <p className="text-xs text-slate-400">
          Restores go to the scratch namespace vow-dr-scratch — production namespaces are never
          restored into. The etcd split-brain scenario is not supported and is refused: it would
          need src/k3s_etcd.sh against live etcd.
        </p>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-4 items-end">
          <div className="md:col-span-2">
            <label className="block text-[11px] font-medium text-slate-400 mb-1">Disaster Scenario</label>
            <select
              value={scenario}
              onChange={(e) => setScenario(e.target.value)}
              className="w-full bg-slate-950 border border-slate-800 rounded-lg p-2.5 text-xs text-slate-200 outline-none focus:border-rose-500"
            >
              <option value="POSTGRES_VOLUME_CORRUPTION">
                💾 PostgreSQL Database Primary Volume Corruption (CSI Snapshot Rehydration)
              </option>
              <option value="NAMESPACE_ACCIDENTAL_DELETION">
                📦 Accidental Namespace Deletion (Nextcloud Full State Restoration)
              </option>
              <option value="ETCD_SPLIT_BRAIN_EMULATION" disabled>
                ⚡ Control Plane State Reconciliation &amp; Split-Brain Healing (not supported — refused)
              </option>
            </select>
          </div>

          <div>
            <button
              onClick={handleLaunchDrill}
              disabled={drilling}
              className="w-full flex items-center justify-center space-x-2 py-2.5 bg-rose-600 hover:bg-rose-500 text-white text-xs font-semibold rounded-lg shadow-sm transition"
            >
              {drilling ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <Play className="w-3.5 h-3.5" />}
              <span>{drilling ? 'Executing Drill...' : 'Initiate DR Drill'}</span>
            </button>
          </div>
        </div>
      </div>

      {/* Active / Recent Drill Telemetry */}
      {currentDrill && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          {/* Step Telemetry */}
          <div className="bg-slate-900/40 border border-slate-800 rounded-xl p-6 space-y-4">
            <div className="flex justify-between items-center border-b border-slate-800 pb-3">
              <div>
                <h3 className="text-sm font-bold text-slate-200">{currentDrill.drillId}</h3>
                <div className="text-[11px] text-slate-400">Target: {currentDrill.targetNamespace}</div>
              </div>
              <div className="text-right">
                <span
                  className={`inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-bold border ${
                    currentDrill.status === 'FAILED'
                      ? 'bg-rose-500/10 text-rose-400 border-rose-500/30'
                      : currentDrill.status === 'DEGRADED'
                        ? 'bg-amber-500/10 text-amber-400 border-amber-500/30'
                        : 'bg-emerald-500/10 text-emerald-400 border-emerald-500/30'
                  }`}
                >
                  Grade {currentDrill.slaGrade} • RTO {currentDrill.rtoSeconds}s
                </span>
              </div>
            </div>

            <div className="space-y-3">
              {currentDrill.steps.map((step, idx) => (
                <div key={idx} className="flex items-start space-x-3 text-xs p-3 bg-slate-950/60 rounded-lg border border-slate-800/80">
                  {step.status === 'COMPLETED' ? (
                    <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
                  ) : step.status === 'FAILED' ? (
                    <XCircle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
                  ) : (
                    <MinusCircle className="w-4 h-4 text-slate-500 shrink-0 mt-0.5" />
                  )}
                  <div className="flex-1">
                    <div className="flex justify-between">
                      <span className="font-semibold text-slate-200">{step.name}</span>
                      <span className="font-mono text-slate-400 text-[11px]">{step.durationMs}ms</span>
                    </div>
                    <div className="text-slate-400 text-[11px] mt-0.5">{step.detail}</div>
                  </div>
                </div>
              ))}
            </div>
          </div>

          {/* Compliance Certificate */}
          <div className="bg-slate-900/40 border border-slate-800 rounded-xl p-6 space-y-3 flex flex-col justify-between">
            <div>
              <div className="flex items-center space-x-2 text-slate-200 font-semibold text-sm border-b border-slate-800 pb-3">
                <FileText className="w-4 h-4 text-sky-400" />
                <span>Measured Drill Report</span>
              </div>
              <pre className="p-4 bg-slate-950 border border-slate-800 rounded-xl text-xs font-mono text-slate-300 leading-relaxed mt-3 overflow-x-auto whitespace-pre-wrap">
                {currentDrill.complianceReport}
              </pre>
            </div>
            <div className="text-[11px] text-slate-500 mt-2">
              Values are measurements from this drill&apos;s Velero objects and readiness probes.
              This is a drill record, not a compliance certificate.
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
