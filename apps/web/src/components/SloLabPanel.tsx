'use client';

import React, { useState } from 'react';
import { api, ApiClientError } from '@/lib/api';
import { useAppUi } from '@/components/Providers';
import { ExclusionRuleConfig, IncidentDto, SloConfigDto } from '@cha-bagan/contracts';
import { Activity, Code2, Download } from 'lucide-react';

interface SloLabProps {
  sloConfig: SloConfigDto | undefined;
  incident: IncidentDto | undefined;
  onRefresh: () => Promise<void>;
  onBanner: (msg: string, isError?: boolean) => void;
}

export function SloLabPanel({ sloConfig, incident, onRefresh, onBanner }: SloLabProps) {
  const { t } = useAppUi();
  const [busy, setBusy] = useState(false);
  const [yamlPreview, setYamlPreview] = useState<{ kind: string; body: string } | null>(null);

  const objective = Number(sloConfig?.objective ?? 0.999);
  const budgetingMethod = sloConfig?.budgeting_method ?? sloConfig?.budgetingMethod ?? 'occurrences';
  const exclusions: ExclusionRuleConfig[] =
    sloConfig?.exclusions_config ?? sloConfig?.exclusionsConfig ?? [];
  const breakdown = incident?.exclusions_breakdown ?? {};
  const exclusionsApplied = Array.isArray(breakdown['exclusionsApplied'])
    ? (breakdown['exclusionsApplied'] as Array<{ ruleId: string; removedCount: number }>)
    : [];

  async function updateSlo(patch: {
    objective?: number;
    budgetingMethod?: 'occurrences' | 'timeslices';
    exclusionsConfig?: ExclusionRuleConfig[];
  }) {
    setBusy(true);
    try {
      const res = await api.updateSlo('payments-api', patch);
      onBanner(`Recomputed ${res.recomputedCount} incident(s)`);
      await onRefresh();
    } catch (err) {
      onBanner(err instanceof ApiClientError ? err.message : 'SLO update failed', true);
    } finally {
      setBusy(false);
    }
  }

  async function toggleExclusion(ruleId: string) {
    const next = exclusions.map((r) => (r.id === ruleId ? { ...r, enabled: !r.enabled } : r));
    await updateSlo({ exclusionsConfig: next });
  }

  async function loadExport(kind: 'openslo' | 'prometheus-rules') {
    try {
      const body = await api.exportSloYaml(kind, 'payments-api');
      setYamlPreview({ kind, body });
    } catch (err) {
      onBanner(err instanceof Error ? err.message : 'Export failed', true);
    }
  }

  return (
    <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-1)] p-4 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <Activity className="h-4 w-4 text-emerald-400" />
          <h2 className="text-sm font-semibold">{t.sloLab}</h2>
          <span className="text-xs font-mono text-[var(--text-muted)]">· Instant recompute</span>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs">
          <div className="inline-flex rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] p-0.5">
            {[0.999, 0.995, 0.99].map((val) => (
              <button
                key={val}
                type="button"
                disabled={busy}
                onClick={() => updateSlo({ objective: val })}
                className={`px-3 py-1.5 rounded-md font-mono transition ${
                  Math.abs(objective - val) < 0.0001
                    ? 'bg-emerald-500/20 text-emerald-300 font-bold'
                    : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                }`}
              >
                {(val * 100).toFixed(1)}%
              </button>
            ))}
          </div>

          <div className="inline-flex rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] p-0.5">
            {(['occurrences', 'timeslices'] as const).map((m) => (
              <button
                key={m}
                type="button"
                disabled={busy}
                onClick={() => updateSlo({ budgetingMethod: m })}
                className={`px-3 py-1.5 rounded-md capitalize transition ${
                  budgetingMethod === m
                    ? 'bg-cyan-500/20 text-cyan-300 font-semibold'
                    : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                }`}
              >
                {m}
              </button>
            ))}
          </div>

          <button
            type="button"
            onClick={() => loadExport('openslo')}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] hover:opacity-90"
          >
            <Download className="h-3.5 w-3.5" /> OpenSLO
          </button>
          <button
            type="button"
            onClick={() => loadExport('prometheus-rules')}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] hover:opacity-90"
          >
            <Code2 className="h-3.5 w-3.5" /> Prom Rules
          </button>
        </div>
      </div>

      <div className="flex flex-wrap gap-2 text-xs">
        {exclusions.map((rule) => {
          const impact = exclusionsApplied.find((e) => e.ruleId === rule.id);
          return (
            <button
              key={rule.id}
              type="button"
              disabled={busy}
              onClick={() => toggleExclusion(rule.id)}
              className={`inline-flex items-center gap-2 rounded-lg border px-3 py-1.5 font-mono transition ${
                rule.enabled
                  ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
                  : 'border-[var(--border-subtle)] bg-[var(--bg-surface-2)] text-[var(--text-muted)]'
              }`}
            >
              <span className="font-bold">{rule.enabled ? 'ON' : 'OFF'}</span>
              <span>{rule.id}</span>
              {impact && <span className="opacity-75">(-{impact.removedCount.toLocaleString()})</span>}
            </button>
          );
        })}
      </div>

      {yamlPreview && (
        <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-0)] p-3 text-xs font-mono space-y-2">
          <div className="flex justify-between items-center text-[var(--text-muted)]">
            <span>{yamlPreview.kind}.yaml</span>
            <button type="button" onClick={() => setYamlPreview(null)} className="hover:underline">
              Close
            </button>
          </div>
          <pre className="whitespace-pre-wrap text-xs max-h-48 overflow-y-auto">{yamlPreview.body}</pre>
        </div>
      )}
    </section>
  );
}
