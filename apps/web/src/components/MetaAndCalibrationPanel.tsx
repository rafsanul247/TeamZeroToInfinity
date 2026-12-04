'use client';
import React from 'react';
import { Bell, Cpu, Target } from 'lucide-react';
import { formatBst } from '@/lib/api';

export function MetaAndCalibrationPanel({
  meta,
  calibration,
}: {
  meta: any;
  calibration: any;
}) {
  return (
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
      {/* R13 / 14B Platform Meta-Observability & 3 Alerts */}
      <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4 space-y-3">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Bell className="h-4 w-4 text-cyan-400" />
            <h2 className="text-sm font-semibold text-slate-100">R13 / R17 Platform Self-Observability &amp; 14B Alerts</h2>
          </div>
          <span className="text-xs font-mono text-slate-400">
            Instance: <span className="text-emerald-300">{meta?.instanceId ?? '—'}</span>
          </span>
        </div>

        <div className="grid grid-cols-3 gap-2 text-xs font-mono">
          <div className="rounded border border-slate-800 bg-slate-950/70 p-2">
            <div className="text-slate-400">API Requests / p95</div>
            <div className="text-slate-100 font-semibold">
              {meta?.platformMetrics?.requestCount ?? 0} req · {meta?.platformMetrics?.p95LatencyMs ?? 0}ms
            </div>
          </div>
          <div className="rounded border border-slate-800 bg-slate-950/70 p-2">
            <div className="text-slate-400">Outbox Queue</div>
            <div className="text-slate-100 font-semibold">{meta?.outboxQueueDepth ?? 0} pending</div>
          </div>
          <div className="rounded border border-slate-800 bg-slate-950/70 p-2">
            <div className="text-slate-400">Worker Heartbeat</div>
            <div className="text-slate-100 font-semibold">
              {meta?.worker ? `${meta.worker.ageSeconds}s ago (${meta.worker.status})` : 'Stopped / Standby'}
            </div>
          </div>
        </div>

        <div className="space-y-1.5">
          {(meta?.alerts ?? []).map((a: any) => (
            <div
              key={a.id}
              className={`flex items-center justify-between rounded border px-2.5 py-1.5 text-xs ${
                a.state === 'FIRING'
                  ? 'border-rose-500/50 bg-rose-500/10 text-rose-200'
                  : 'border-emerald-500/30 bg-emerald-500/5 text-emerald-200'
              }`}
            >
              <div>
                <div className="font-semibold">{a.name}</div>
                <div className="text-[11px] opacity-80 font-mono">{a.condition} ({a.window})</div>
              </div>
              <span className="font-mono font-bold px-2 py-0.5 rounded bg-slate-950/60">
                {a.state} {a.evidence?.length ? `(${a.evidence.length})` : ''}
              </span>
            </div>
          ))}
        </div>
      </div>

      {/* R14 Calibration & Learning Metrics */}
      <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4 space-y-3">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Target className="h-4 w-4 text-violet-400" />
            <h2 className="text-sm font-semibold text-slate-100">R14 Calibration &amp; Operator Correction Learning</h2>
          </div>
          <Cpu className="h-4 w-4 text-slate-500" />
        </div>

        <div className="grid grid-cols-4 gap-2 text-xs font-mono">
          <div className="rounded border border-slate-800 bg-slate-950/70 p-2">
            <div className="text-slate-400">Evaluated</div>
            <div className="text-lg font-bold text-slate-100">{calibration?.totalEvaluated ?? 0}</div>
          </div>
          <div className="rounded border border-slate-800 bg-slate-950/70 p-2">
            <div className="text-slate-400">Precision</div>
            <div className="text-lg font-bold text-emerald-400">
              {((calibration?.attributionPrecision ?? 1) * 100).toFixed(0)}%
            </div>
          </div>
          <div className="rounded border border-slate-800 bg-slate-950/70 p-2">
            <div className="text-slate-400">Evidence Valid</div>
            <div className="text-lg font-bold text-cyan-400">
              {((calibration?.evidencePathValidity ?? 1) * 100).toFixed(0)}%
            </div>
          </div>
          <div className="rounded border border-slate-800 bg-slate-950/70 p-2">
            <div className="text-slate-400">Corrections</div>
            <div className="text-lg font-bold text-amber-300">{calibration?.operatorCorrectionsCount ?? 0}</div>
          </div>
        </div>

        <div className="max-h-40 overflow-y-auto space-y-1 text-xs font-mono">
          {(calibration?.cases ?? []).map((c: any) => (
            <div key={c.incidentId} className="flex items-center justify-between rounded bg-slate-950/60 px-2 py-1 border border-slate-800/70">
              <span className="text-slate-300">
                {c.incidentId} ({c.scenario}) → <span className="text-cyan-300">{c.object}</span>
              </span>
              <span className="text-slate-400">
                {c.severity} {c.corrected ? '✏️ Corrected' : ''}
              </span>
            </div>
          ))}
        </div>
        <div className="text-[11px] text-slate-500">
          All timestamps stored in UTC and displayed in Asia/Dhaka ({formatBst(new Date().toISOString())}).
        </div>
      </div>
    </div>
  );
}
