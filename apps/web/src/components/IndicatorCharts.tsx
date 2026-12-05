'use client';

import React, { useMemo } from 'react';
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { BurnTierEvaluationDto, ExclusionImpactDto, IncidentDto, TimelinePointDto } from '@cha-bagan/contracts';
import { Sparkles } from 'lucide-react';

interface IndicatorChartsProps {
  incident: IncidentDto;
  objective: number;
  onExplainWaterfall: () => void;
}

export function IndicatorCharts({ incident, objective, onExplainWaterfall }: IndicatorChartsProps) {
  const breakdown = incident.exclusions_breakdown ?? {};
  const exclusions = (Array.isArray(breakdown['exclusionsApplied']) ? breakdown['exclusionsApplied'] : []) as ExclusionImpactDto[];
  const tiers = (Array.isArray(breakdown['tiers']) ? breakdown['tiers'] : []) as BurnTierEvaluationDto[];
  const timelineRaw = (Array.isArray(breakdown['timelineBuckets']) ? breakdown['timelineBuckets'] : []) as TimelinePointDto[];

  const rawRate = Number(breakdown['rawErrorRate'] ?? incident.internal_err_rate ?? incident.user_visible_err_rate ?? 0);
  const userRate = Number(incident.user_visible_err_rate ?? 0);
  const internalRate = Number(incident.internal_err_rate ?? rawRate);
  const retryAmp = Number(incident.retry_amplification ?? 1);
  const shortBurn = Number(incident.burn_rate_short ?? 0);
  const longBurn = Number(incident.burn_rate_long ?? shortBurn);
  const consumed = Math.min(1, Math.max(0, Number(incident.error_budget_consumed ?? 0)));
  const remaining = Math.max(0, 1 - consumed);

  const waterfallSteps = useMemo(() => {
    const steps: Array<{ label: string; rule: string; ratePct: number; removed: number }> = [
      { label: 'Raw Edge', rule: 'all', ratePct: Number((rawRate * 100).toFixed(2)), removed: 0 },
    ];
    let curRate = rawRate;
    for (const ex of exclusions) {
      if (!ex.enabled) continue;
      const delta = Math.max(0, ex.errorRateWithoutRule - userRate);
      curRate = Math.max(userRate, curRate - delta);
      steps.push({
        label: `- ${ex.ruleId.replace('mesh-local-', '').replace('-route', '')}`,
        rule: ex.ruleId,
        ratePct: Number((curRate * 100).toFixed(2)),
        removed: ex.removedCount,
      });
    }
    steps.push({
      label: 'User SLI',
      rule: 'edge-visible',
      ratePct: Number((userRate * 100).toFixed(2)),
      removed: 0,
    });
    return steps;
  }, [rawRate, userRate, exclusions]);

  const timelineData = useMemo(() => {
    return timelineRaw.map((pt) => ({
      time: pt.ts.slice(11, 16),
      rawPct: Number((pt.rawErrorRate * 100).toFixed(2)),
      userPct: Number((pt.userVisibleErrorRate * 100).toFixed(2)),
    }));
  }, [timelineRaw]);

  const internalVsUserData = useMemo(
    () => [
      { name: 'Internal', pct: Number((internalRate * 100).toFixed(2)) },
      { name: 'User SLI', pct: Number((userRate * 100).toFixed(2)) },
    ],
    [internalRate, userRate]
  );

  const ringRadius = 34;
  const ringCirc = 2 * Math.PI * ringRadius;
  const ringOffset = ringCirc * (1 - consumed);
  const maxWaterfall = Math.max(1, ...waterfallSteps.map((s) => s.ratePct));

  return (
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 text-sm">
      {/* Card 1: Exclusion Waterfall */}
      <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-1)]/90 backdrop-blur-md p-4 space-y-3">
        <div className="flex items-center justify-between">
          <h3 className="font-semibold">Exclusion Waterfall</h3>
          <button
            type="button"
            onClick={onExplainWaterfall}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-purple-500/40 bg-purple-500/15 text-purple-300 text-xs font-mono hover:bg-purple-500/25"
          >
            <Sparkles className="h-3 w-3" /> ai
          </button>
        </div>

        <div className="space-y-2.5">
          {waterfallSteps.map((st, idx) => {
            const widthPct = Math.max(4, Math.round((st.ratePct / maxWaterfall) * 100));
            const isFinal = idx === waterfallSteps.length - 1;
            return (
              <div key={`${st.rule}-${idx}`} className="space-y-1">
                <div className="flex justify-between font-mono text-xs">
                  <span>{st.label}</span>
                  <span>
                    {st.ratePct}% {st.removed > 0 ? `(-${st.removed.toLocaleString()})` : ''}
                  </span>
                </div>
                <div className="h-2.5 w-full rounded-full bg-[var(--bg-surface-2)] overflow-hidden">
                  <div
                    className={`h-full rounded-full transition-all duration-500 ${
                      isFinal
                        ? st.ratePct > (1 - objective) * 100
                          ? 'bg-rose-500'
                          : 'bg-emerald-500'
                        : idx === 0
                          ? 'bg-amber-500'
                          : 'bg-cyan-500'
                    }`}
                    style={{ width: `${widthPct}%` }}
                  />
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* Card 2: Burn-Rate Ladder */}
      <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-1)]/90 backdrop-blur-md p-4 space-y-3">
        <div className="flex items-center justify-between">
          <h3 className="font-semibold">Burn-Rate Ladder</h3>
          <span className="font-mono text-xs text-[var(--text-muted)]">1-win: {shortBurn}x</span>
        </div>

        <div className="grid grid-cols-2 gap-3 font-mono">
          <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] p-3">
            <div className="text-xs text-[var(--text-muted)]">Short Window</div>
            <div className={`text-xl font-bold ${shortBurn >= 14.4 ? 'text-rose-400' : 'text-emerald-400'}`}>
              {shortBurn}x
            </div>
          </div>
          <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] p-3">
            <div className="text-xs text-[var(--text-muted)]">Long Window</div>
            <div className={`text-xl font-bold ${longBurn >= 14.4 ? 'text-rose-400' : 'text-emerald-400'}`}>
              {longBurn}x
            </div>
          </div>
        </div>

        {tiers.length > 0 ? (
          <div className="grid grid-cols-4 gap-2 font-mono text-xs">
            {tiers.map((t) => (
            <div
              key={t.tier}
              className={`rounded-lg border p-2 text-center ${
                t.firing
                  ? 'border-rose-500/60 bg-rose-500/15 text-rose-300 font-bold'
                  : 'border-[var(--border-subtle)] bg-[var(--bg-surface-2)] text-[var(--text-muted)]'
              }`}
            >
              <div>T{t.tier}</div>
              <div>{t.thresholdFactor}x</div>
            </div>
            ))}
          </div>
        ) : (
          <p className="text-xs text-[var(--text-muted)]">No burn-rate tier data for this incident.</p>
        )}
      </div>

      {/* Card 3: Smooth Error Rate Area Timeline */}
      <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-1)]/90 backdrop-blur-md p-4 space-y-3">
        <div className="flex items-center justify-between">
          <h3 className="font-semibold">Error Rate Timeline</h3>
          <span className="font-mono text-xs text-[var(--text-muted)]">Raw vs User</span>
        </div>
        <div className="h-[170px] w-full">
          {timelineData.length > 0 ? (
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={timelineData} margin={{ top: 8, right: 16, left: -12, bottom: 0 }}>
              <defs>
                <linearGradient id="rawGrad" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="5%" stopColor="#f59e0b" stopOpacity={0.35} />
                  <stop offset="95%" stopColor="#f59e0b" stopOpacity={0} />
                </linearGradient>
                <linearGradient id="userGrad" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="5%" stopColor="#ef4444" stopOpacity={0.45} />
                  <stop offset="95%" stopColor="#ef4444" stopOpacity={0} />
                </linearGradient>
              </defs>
              <CartesianGrid strokeDasharray="3 3" stroke="rgba(148,163,184,0.12)" />
              <XAxis dataKey="time" tick={{ fontSize: 11, fill: '#94a3b8' }} />
              <YAxis tick={{ fontSize: 11, fill: '#94a3b8' }} unit="%" />
              <Tooltip
                contentStyle={{
                  backgroundColor: 'rgba(15, 22, 36, 0.95)',
                  borderColor: 'rgba(148, 163, 184, 0.25)',
                  borderRadius: '8px',
                  fontSize: '12px',
                }}
              />
              {timelineData[0]?.time && (
                <ReferenceLine x={timelineData[0].time} stroke="#a855f7" strokeDasharray="4 4" label={{ value: 'Change', fill: '#c084fc', fontSize: 11 }} />
              )}
              {timelineData[Math.min(1, timelineData.length - 1)]?.time && (
                <ReferenceLine
                  x={timelineData[Math.min(1, timelineData.length - 1)]!.time}
                  stroke="#ef4444"
                  strokeDasharray="3 3"
                  label={{ value: 'Onset', fill: '#fca5a5', fontSize: 11 }}
                />
              )}
              <Area type="monotone" dataKey="rawPct" name="Raw %" stroke="#f59e0b" fill="url(#rawGrad)" strokeWidth={2} />
              <Area type="monotone" dataKey="userPct" name="User %" stroke="#ef4444" fill="url(#userGrad)" strokeWidth={2.5} />
              </AreaChart>
            </ResponsiveContainer>
          ) : (
            <div className="flex h-full items-center justify-center rounded-lg border border-dashed border-[var(--border-subtle)] text-xs text-[var(--text-muted)]">
              No time-series samples available
            </div>
          )}
        </div>
      </div>

      {/* Card 4: Budget Ring & Retry Amplification */}
      <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-1)]/90 backdrop-blur-md p-4 space-y-3">
        <div className="flex items-center justify-between">
          <h3 className="font-semibold">Error Budget &amp; Retries</h3>
          <span className="font-mono text-xs text-amber-400">Retry amp: {retryAmp}x</span>
        </div>
        <div className="flex items-center gap-4">
          <svg width="88" height="88" viewBox="0 0 88 88" className="shrink-0">
            <circle cx="44" cy="44" r={ringRadius} fill="none" stroke="rgba(148,163,184,0.2)" strokeWidth="8" />
            <circle
              cx="44"
              cy="44"
              r={ringRadius}
              fill="none"
              stroke={consumed > 0.2 ? '#ef4444' : '#10b981'}
              strokeWidth="8"
              strokeDasharray={ringCirc}
              strokeDashoffset={ringOffset}
              strokeLinecap="round"
              transform="rotate(-90 44 44)"
              style={{ transition: 'stroke-dashoffset 0.5s ease' }}
            />
            <text x="44" y="48" textAnchor="middle" className="fill-current text-xs font-mono font-bold">
              {(consumed * 100).toFixed(1)}%
            </text>
          </svg>
          <div className="flex-1 space-y-2">
            <div className="flex justify-between font-mono text-xs">
              <span className="text-[var(--text-muted)]">Budget Left</span>
              <span className="text-emerald-400 font-bold">{(remaining * 100).toFixed(1)}%</span>
            </div>
            <div className="h-[84px] w-full">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={internalVsUserData} layout="vertical" margin={{ top: 0, right: 12, left: 0, bottom: 0 }}>
                  <XAxis type="number" hide />
                  <YAxis type="category" dataKey="name" width={70} tick={{ fontSize: 12, fill: '#94a3b8' }} />
                  <Tooltip />
                  <Bar dataKey="pct" fill="#06b6d4" radius={[0, 6, 6, 0]} />
                </BarChart>
              </ResponsiveContainer>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
