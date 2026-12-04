'use client';

import React from 'react';
import { Bell, Cpu, ShieldAlert, Target } from 'lucide-react';
import { CalibrationResponse, MetaObservabilityResponse } from '@cha-bagan/contracts';
import { useAppUi } from '@/components/Providers';

interface MetaPanelProps {
  meta: MetaObservabilityResponse | undefined;
  calibration: CalibrationResponse | undefined;
}

export function MetaAndCalibrationPanel({ meta, calibration }: MetaPanelProps) {
  const { t } = useAppUi();

  return (
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 text-sm">
      <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-1)] p-4 space-y-3">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Bell className="h-4 w-4 text-cyan-400" />
            <h2 className="font-semibold">{t.platformHealth}</h2>
          </div>
          <span className="text-xs font-mono text-[var(--text-muted)]">{meta?.instanceId ?? '—'}</span>
        </div>

        <div className="grid grid-cols-3 gap-3 text-xs font-mono">
          <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] p-3">
            <div className="text-[var(--text-muted)]">API p95</div>
            <div className="text-sm font-bold mt-0.5">{meta?.platformMetrics.p95LatencyMs ?? 0}ms</div>
          </div>
          <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] p-3">
            <div className="text-[var(--text-muted)]">Outbox</div>
            <div className="text-sm font-bold mt-0.5">{meta?.outboxQueueDepth ?? 0} queued</div>
          </div>
          <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] p-3">
            <div className="text-[var(--text-muted)]">Worker</div>
            <div className="text-sm font-bold mt-0.5">{meta?.worker ? meta.worker.status : 'Standby'}</div>
          </div>
        </div>

        <div className="space-y-2">
          {(meta?.alerts ?? []).map((a) => (
            <div
              key={a.id}
              className={`flex items-center justify-between rounded-lg border px-3 py-2 text-xs ${
                a.state === 'FIRING'
                  ? 'border-rose-500/50 bg-rose-500/10 text-rose-300'
                  : 'border-emerald-500/30 bg-emerald-500/5 text-emerald-300'
              }`}
            >
              <span className="font-semibold truncate pr-2">{a.name}</span>
              <span className="inline-flex items-center gap-1 font-mono font-bold px-2 py-0.5 rounded bg-[var(--bg-surface-0)] shrink-0">
                <ShieldAlert className="h-3.5 w-3.5" />
                {a.state}
              </span>
            </div>
          ))}
        </div>
      </section>

      <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-1)] p-4 space-y-3">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Target className="h-4 w-4 text-purple-400" />
            <h2 className="font-semibold">Calibration</h2>
          </div>
          <Cpu className="h-4 w-4 text-[var(--text-muted)]" />
        </div>

        <div className="grid grid-cols-4 gap-3 text-xs font-mono">
          <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] p-3">
            <div className="text-[var(--text-muted)]">Cases</div>
            <div className="text-lg font-bold mt-0.5">{calibration?.totalEvaluated ?? 0}</div>
          </div>
          <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] p-3">
            <div className="text-[var(--text-muted)]">Precision</div>
            <div className="text-lg font-bold text-emerald-400 mt-0.5">
              {((calibration?.attributionPrecision ?? 1) * 100).toFixed(0)}%
            </div>
          </div>
          <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] p-3">
            <div className="text-[var(--text-muted)]">Evidence</div>
            <div className="text-lg font-bold text-cyan-400 mt-0.5">
              {((calibration?.evidencePathValidity ?? 1) * 100).toFixed(0)}%
            </div>
          </div>
          <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] p-3">
            <div className="text-[var(--text-muted)]">Edits</div>
            <div className="text-lg font-bold text-amber-400 mt-0.5">{calibration?.operatorCorrectionsCount ?? 0}</div>
          </div>
        </div>

        <div className="max-h-44 overflow-y-auto space-y-1.5 text-xs font-mono">
          {(calibration?.cases ?? []).slice(0, 10).map((c) => (
            <div
              key={c.incidentId}
              className="flex items-center justify-between rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] px-3 py-1.5"
            >
              <span className="truncate">
                {c.incidentId} · {c.object}
              </span>
              <span className={c.corrected ? 'text-amber-400 font-semibold' : 'text-[var(--text-muted)]'}>
                {c.corrected ? 'CORRECTED' : c.severity}
              </span>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
