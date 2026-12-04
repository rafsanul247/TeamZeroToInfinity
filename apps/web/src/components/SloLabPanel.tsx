'use client';
import React, { useState } from 'react';
import { apiFetch, API_BASE } from '@/lib/api';
import { Activity, Download, RefreshCw, ShieldAlert } from 'lucide-react';

interface SloLabProps {
  sloConfig: any;
  incident: any;
  onRefresh: () => Promise<void>;
  onBanner: (msg: string, isError?: boolean) => void;
}

export function SloLabPanel({ sloConfig, incident, onRefresh, onBanner }: SloLabProps) {
  const [busy, setBusy] = useState(false);
  const [yamlPreview, setYamlPreview] = useState<string | null>(null);

  const objective = Number(sloConfig?.objective ?? 0.999);
  const budgetingMethod = sloConfig?.budgeting_method ?? 'occurrences';
  const exclusions: any[] = sloConfig?.exclusions_config ?? [];
  const breakdown = incident?.exclusions_breakdown ?? {};
  const exclusionsApplied: any[] = breakdown.exclusionsApplied ?? [];
  const tiers: any[] = breakdown.tiers ?? [];

  async function updateSlo(patch: Record<string, unknown>) {
    setBusy(true);
    try {
      const res = await apiFetch('/api/slo/payments-api', {
        method: 'PUT',
        body: JSON.stringify(patch),
      });
      onBanner(`Recomputed ${res.recomputedCount} incident(s) from stored telemetry (no re-ingest)!`);
      await onRefresh();
    } catch (e: any) {
      onBanner(e.message, true);
    } finally {
      setBusy(false);
    }
  }

  async function loadExport(kind: 'openslo' | 'prometheus-rules') {
    const res = await fetch(`${API_BASE}/api/exports/${kind}/payments-api`);
    setYamlPreview(await res.text());
  }

  return (
    <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <Activity className="h-4 w-4 text-emerald-400" />
          <h2 className="text-sm font-semibold text-slate-100">
            R1 / R8 Live SLO & Burn-Rate Evaluator (Recomputes on Stored Telemetry)
          </h2>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span className="text-slate-400">Objective:</span>
          {[0.999, 0.995, 0.99].map((val) => (
            <button
              key={val}
              disabled={busy}
              onClick={() => updateSlo({ objective: val })}
              className={`px-2.5 py-1 rounded border font-mono transition ${
                Math.abs(objective - val) < 0.0001
                  ? 'border-emerald-500 bg-emerald-500/20 text-emerald-300'
                  : 'border-slate-700 bg-slate-800 text-slate-300 hover:border-slate-500'
              }`}
            >
              {(val * 100).toFixed(1)}%
            </button>
          ))}

          <span className="ml-2 text-slate-400">Method:</span>
          {(['occurrences', 'timeslices'] as const).map((m) => (
            <button
              key={m}
              disabled={busy}
              onClick={() => updateSlo({ budgetingMethod: m })}
              className={`px-2.5 py-1 rounded border capitalize ${
                budgetingMethod === m
                  ? 'border-cyan-500 bg-cyan-500/20 text-cyan-300'
                  : 'border-slate-700 bg-slate-800 text-slate-300 hover:border-slate-500'
              }`}
            >
              {m}
            </button>
          ))}

          <button
            onClick={() => loadExport('openslo')}
            className="ml-2 inline-flex items-center gap-1 px-2.5 py-1 rounded border border-slate-700 bg-slate-800 hover:bg-slate-700 text-slate-200"
          >
            <Download className="h-3 w-3" /> OpenSLO
          </button>
          <button
            onClick={() => loadExport('prometheus-rules')}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-slate-700 bg-slate-800 hover:bg-slate-700 text-slate-200"
          >
            <Download className="h-3 w-3" /> Prom Rules
          </button>
        </div>
      </div>

      {/* Exclusion Config Toggles */}
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className="text-slate-400">Exclusions (Config):</span>
        {exclusions.map((rule) => (
          <button
            key={rule.id}
            disabled={busy}
            onClick={() => {
              const next = exclusions.map((r) => (r.id === rule.id ? { ...r, enabled: !r.enabled } : r));
              updateSlo({ exclusionsConfig: next });
            }}
            className={`px-2.5 py-1 rounded-full border transition ${
              rule.enabled
                ? 'border-emerald-500/50 bg-emerald-500/10 text-emerald-300'
                : 'border-rose-500/40 bg-rose-500/10 text-rose-300 line-through'
            }`}
          >
            {rule.id}: {rule.enabled ? 'ON' : 'OFF'}
          </button>
        ))}
        {busy && <RefreshCw className="h-3.5 w-3.5 animate-spin text-emerald-400" />}
      </div>

      {incident && (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
          {/* Exclusions Consequences Table */}
          <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-3">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-400 mb-2">
              Exclusions Applied & What-If Impact
            </h3>
            {exclusionsApplied.length === 0 ? (
              <p className="text-xs text-slate-500">No per-request exclusion breakdown for this scenario.</p>
            ) : (
              <div className="space-y-2 text-xs">
                {exclusionsApplied.map((ex) => (
                  <div key={ex.ruleId} className="flex items-center justify-between border-b border-slate-800/80 pb-1.5">
                    <div>
                      <div className="font-mono text-slate-200">{ex.ruleId}</div>
                      <div className="text-slate-400">
                        Removed: <span className="text-amber-300 font-semibold">{ex.removedCount.toLocaleString()}</span> ({ex.removedErrors} err)
                      </div>
                    </div>
                    <div className="text-right font-mono">
                      <div className="text-slate-300">Without rule: {(ex.errorRateWithoutRule * 100).toFixed(2)}%</div>
                      <div className="text-slate-400">Burn: {ex.burnRateWithoutRule.toFixed(1)}x</div>
                    </div>
                  </div>
                ))}
              </div>
            )}
            <div className="mt-2 pt-2 border-t border-slate-800 flex justify-between text-xs font-mono">
              <span className="text-slate-400">Shed rate (429/RL): {(Number(breakdown.shedRate ?? 0) * 100).toFixed(2)}%</span>
              <span className="text-slate-400">Retry Amp: {incident.retry_amplification ?? 1}x</span>
            </div>
          </div>

          {/* 4-Tier Multi-Window Burn Rate Ladder */}
          <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-3">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-400 mb-2">
              4-Tier Multi-Window Burn Rate Ladder
            </h3>
            <div className="space-y-1.5 text-xs">
              {tiers.map((t) => (
                <div
                  key={t.tier}
                  className={`flex items-center justify-between rounded px-2 py-1 border ${
                    t.firing ? 'border-rose-500/50 bg-rose-500/10 text-rose-200' : 'border-slate-800 bg-slate-900/50 text-slate-300'
                  }`}
                >
                  <span className="font-mono">
                    Tier {t.tier} ({t.longWindow} &amp; {t.shortWindow} @ {t.thresholdFactor}x)
                  </span>
                  <span className="font-mono font-semibold">
                    L:{t.longBurnRate}x / S:{t.shortBurnRate}x {t.firing ? '🔥 FIRE' : 'OK'}
                  </span>
                </div>
              ))}
            </div>
          </div>

          {/* R8 Special Guards: Merchant M-1007, Latency, Scrape Gap, Counter Resets */}
          <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-3 space-y-2 text-xs">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
              R8 Deep Signals (Merchants, Latency, Gaps, Resets)
            </h3>
            <div className="grid grid-cols-2 gap-2 font-mono">
              <div className="rounded bg-slate-900 p-2 border border-slate-800">
                <div className="text-slate-400 text-[11px]">Latency p99</div>
                <div className={`text-sm font-bold ${(breakdown.latencyP99Ms ?? 0) > 300 ? 'text-amber-400' : 'text-emerald-400'}`}>
                  {breakdown.latencyP99Ms ?? '—'} ms
                </div>
              </div>
              <div className="rounded bg-slate-900 p-2 border border-slate-800">
                <div className="text-slate-400 text-[11px]">Counter Resets / Gaps</div>
                <div className="text-sm font-bold text-cyan-300">
                  {breakdown.counterResetsDetected ?? 0} resets / {breakdown.scrapeGapBuckets ?? 0} gaps
                </div>
              </div>
            </div>

            {breakdown.scrapeGapDetected && (
              <div className="flex items-center gap-1.5 rounded border border-amber-500/40 bg-amber-500/10 px-2 py-1 text-amber-200">
                <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
                No-data scrape gap detected ({breakdown.scrapeGapBuckets} min); handled without false error spike.
              </div>
            )}

            {(breakdown.merchantAnomalies ?? []).length > 0 && (
              <div className="rounded border border-rose-500/40 bg-rose-500/10 px-2 py-1.5 text-rose-200">
                <span className="font-semibold">Per-Merchant Alert:</span>{' '}
                {(breakdown.merchantAnomalies as any[])
                  .map((m) => `${m.merchantId}: ${(m.errorRate * 100).toFixed(1)}% fail (${m.errorRequests}/${m.totalRequests})`)
                  .join(', ')}
              </div>
            )}

            {(breakdown.lowTrafficRoutesGuarded ?? []).some((r: any) => r.guarded) && (
              <div className="rounded border border-slate-700 bg-slate-900 px-2 py-1 text-slate-300">
                Low-traffic guard active on:{' '}
                {(breakdown.lowTrafficRoutesGuarded as any[])
                  .filter((r) => r.guarded)
                  .map((r) => `${r.route} (${r.rps} rps)`)
                  .join(', ')}
              </div>
            )}
          </div>
        </div>
      )}

      {yamlPreview && (
        <div className="rounded-lg border border-slate-700 bg-slate-950 p-3">
          <div className="flex justify-between items-center mb-1">
            <span className="text-xs font-mono text-emerald-400">Generated Config Export</span>
            <button onClick={() => setYamlPreview(null)} className="text-xs text-slate-400 hover:text-white">
              Close
            </button>
          </div>
          <pre className="text-xs font-mono text-slate-200 overflow-x-auto whitespace-pre-wrap">{yamlPreview}</pre>
        </div>
      )}
    </div>
  );
}
