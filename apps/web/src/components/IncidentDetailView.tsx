'use client';

import React, { useEffect, useMemo, useState } from 'react';
import dynamic from 'next/dynamic';
import {
  ActionRequest,
  ApprovalRequest,
  AutonomyLevel,
  EvidenceLinkDto,
  ExplainResponse,
  IncidentDetailResponse,
  IncidentStatus,
  LadderLevel,
  ServicesResponse,
} from '@cha-bagan/contracts';
import { api, ApiClientError, formatBst } from '@/lib/api';
import { useAppUi } from '@/components/Providers';
import {
  AlertTriangle,
  Bot,
  CheckCircle2,
  ChevronRight,
  Clock,
  FileText,
  GitPullRequest,
  History,
  Pause,
  Play,
  RefreshCw,
  ShieldCheck,
  ShieldX,
  SkipForward,
  Sparkles,
  Wrench,
  X,
} from 'lucide-react';

const CausalGraph = dynamic(
  () => import('@/components/CausalGraph').then((m) => m.CausalGraph),
  {
    ssr: false,
    loading: () => (
      <div className="h-[340px] w-full animate-pulse rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-2)]" />
    ),
  }
);

const IndicatorCharts = dynamic(
  () => import('@/components/IndicatorCharts').then((m) => m.IndicatorCharts),
  {
    ssr: false,
    loading: () => (
      <div className="h-[300px] w-full animate-pulse rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-2)]" />
    ),
  }
);

const STAGES = [
  'Collect',
  'Observe',
  'Correlate',
  'Attribute',
  'Decide',
  'Remediate',
  'Verify',
  'Learn',
] as const;

const LADDER_ORDER: LadderLevel[] = [
  'retry_with_backoff',
  'refresh',
  'circuit_break',
  'fall_back',
  'roll_back',
  'quarantine',
  'escalate',
];

const GUARD_ORDER = [
  { key: 'human_recency_guard', label: 'Human Hold' },
  { key: 'emergency_pattern_guard', label: 'Emergency' },
  { key: 'self_heal_ownership_guard', label: 'GitOps Owner' },
  { key: 'sync_window_guard', label: 'Sync Window' },
  { key: 'idempotency_guard', label: 'Idempotency' },
  { key: 'blast_radius_guard', label: 'Blast Radius' },
  { key: 'autonomy_level_guard', label: 'Autonomy Gate' },
] as const;

const VALID_NEXT: Record<IncidentStatus, IncidentStatus[]> = {
  DETECTED: ['ATTRIBUTING', 'NEEDS_REVIEW', 'ESCALATED'],
  ATTRIBUTING: ['ATTRIBUTED', 'NEEDS_REVIEW', 'ESCALATED'],
  ATTRIBUTED: ['PLANNING', 'NEEDS_REVIEW', 'ESCALATED'],
  NEEDS_REVIEW: ['ATTRIBUTING', 'PLANNING', 'ESCALATED'],
  PLANNING: ['AWAITING_APPROVAL', 'EXECUTING', 'NEEDS_REVIEW', 'ESCALATED'],
  AWAITING_APPROVAL: ['EXECUTING', 'NEEDS_REVIEW', 'ESCALATED'],
  EXECUTING: ['VERIFYING', 'ESCALATED', 'PLANNING'],
  VERIFYING: ['RESOLVED', 'PLANNING', 'ESCALATED'],
  RESOLVED: ['ATTRIBUTING'],
  ESCALATED: ['PLANNING', 'ATTRIBUTING'],
};

function shortenNarrative(text: string): string {
  const sentences = text.split(/(?<=[.!?])\s+/).filter(Boolean);
  return sentences.slice(0, 2).join(' ');
}

interface DrawerContent {
  title: string;
  subtitle?: string;
  body: string;
  query?: string;
  jsonPayload?: unknown;
}

interface IncidentDetailViewProps {
  detail: IncidentDetailResponse | undefined;
  servicesData: ServicesResponse | undefined;
  objective: number;
  role: string;
  readOnlyDegraded: boolean;
  onRefresh: () => Promise<void>;
  onBanner: (msg: string, isError?: boolean) => void;
  onOptimisticStatus?: (next: IncidentStatus) => void;
}

export function IncidentDetailView({
  detail,
  servicesData,
  objective,
  role,
  readOnlyDegraded,
  onRefresh,
  onBanner,
  onOptimisticStatus,
}: IncidentDetailViewProps) {
  const { t } = useAppUi();
  const [drawer, setDrawer] = useState<DrawerContent | null>(null);
  const [explainBox, setExplainBox] = useState<ExplainResponse | null>(null);
  const [historyFilter, setHistoryFilter] = useState<string>('ALL');
  const [expandedSeq, setExpandedSeq] = useState<string | null>(null);
  const [trajIdx, setTrajIdx] = useState<number>(0);
  const [playingTraj, setPlayingTraj] = useState(false);

  const [editingPlan, setEditingPlan] = useState(false);
  const [editTarget, setEditTarget] = useState('DestinationRule/ledger-service');
  const [editField, setEditField] = useState('trafficPolicy.connectionPool.tcp.maxConnections');
  const [editToVal, setEditToVal] = useState('200');
  const [editNote, setEditNote] = useState('Operator adjustment');

  const [verifyErrRate, setVerifyErrRate] = useState('0.0005');
  const [causeRemoved, setCauseRemoved] = useState(true);
  const [retryStorm, setRetryStorm] = useState(false);

  const trajectories = detail?.trajectories ?? [];

  useEffect(() => {
    setTrajIdx(Math.max(0, trajectories.length - 1));
    setPlayingTraj(false);
    setExplainBox(null);
  }, [detail?.incident.id, trajectories.length]);

  useEffect(() => {
    if (!playingTraj || trajectories.length === 0) return;
    const timer = setInterval(() => {
      setTrajIdx((prev) => {
        if (prev + 1 >= trajectories.length) {
          setPlayingTraj(false);
          return prev;
        }
        return prev + 1;
      });
    }, 900);
    return () => clearInterval(timer);
  }, [playingTraj, trajectories.length]);

  const stageNodes = useMemo(() => {
    if (!detail) return [];
    const inc = detail.incident;
    const attr = detail.attributions[0];
    const plan = detail.plans[0];
    const ver = detail.verifications[0];
    const burn = Number(inc.burn_rate_short ?? 0);
    const earlyClean = burn < 1 && inc.severity !== 'SEV-1' && !inc.severity_reason.includes('CrashLoopBackOff');

    return STAGES.map((name, idx) => {
      let state: 'done' | 'running' | 'ended-here' | 'skipped' = 'done';
      let reason = `${name} complete`;
      if (name === 'Observe' && earlyClean) {
        state = 'ended-here';
        reason = 'Observe: nothing user-visible burning';
      } else if (name === 'Attribute' && attr?.declined_insufficient) {
        state = 'ended-here';
        reason = 'Attribute: insufficient evidence (NEEDS_REVIEW)';
      } else if (name === 'Decide' && plan?.approval_state === 'ESCALATED') {
        state = 'ended-here';
        reason = 'Decide: blocked by controller/guardrail';
      } else if (name === 'Remediate') {
        state = detail.actions.length > 0 ? 'done' : inc.status === 'EXECUTING' ? 'running' : idx > 4 && earlyClean ? 'skipped' : 'running';
        reason = detail.actions.length > 0 ? 'Saga executed' : 'Pending approval / action';
      } else if (name === 'Verify') {
        state = ver?.passed ? 'done' : inc.status === 'VERIFYING' ? 'running' : 'skipped';
        reason = ver ? (ver.passed ? 'Cause & symptom verified' : ver.failure_reason ?? 'Failed') : 'Awaiting verification';
      } else if (name === 'Learn') {
        state = inc.status === 'RESOLVED' || Boolean(attr?.correction_note) ? 'done' : 'skipped';
        reason = attr?.correction_note ? 'Correction stored' : 'Ready for review';
      }
      return { name, state, reason };
    });
  }, [detail]);

  if (!detail) {
    return (
      <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-1)] p-8 text-center text-sm text-[var(--text-muted)]">
        Select an incident on the left or replay a scenario.
      </div>
    );
  }

  const inc = detail.incident;
  const attr = detail.attributions[0];
  const plan = detail.plans[0];
  const rev = (plan?.reversibility ?? {}) as { target?: string; arguments?: Record<string, unknown> };
  const safetyChecks = plan?.safety_checks ?? [];
  const breakdown = inc.exclusions_breakdown ?? {};
  const injections = Array.isArray(breakdown['injectionDetections'])
    ? (breakdown['injectionDetections'] as Array<{ source: string; id: string; snippet: string }>)
    : [];
  const joinGaps = Array.isArray(breakdown['joinGaps'])
    ? (breakdown['joinGaps'] as Array<{ kind: string; detail: string }>)
    : [];

  const latestVer = detail.verifications[0];
  const latestPullRequest = detail.actions
    .map((action) => action.after_state?.['pullRequest'])
    .find((value): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value));
  const idempotencyKey = `remediate-${inc.id}-${plan?.id ?? 'default'}`;
  const isAiUnavailable = inc.processing_state === 'AI_UNAVAILABLE';
  const userErrPct = `${(Number(inc.user_visible_err_rate ?? 0) * 100).toFixed(2)}%`;
  const burnVal = `${Number(inc.burn_rate_short ?? 0)}x`;
  const blockedGuards = safetyChecks.filter((s) => !s.passed);

  async function runMut<T>(fn: () => Promise<T>, okMsg: string, optimistic?: IncidentStatus) {
    if (optimistic && onOptimisticStatus) onOptimisticStatus(optimistic);
    try {
      await fn();
      onBanner(okMsg);
      await onRefresh();
    } catch (err) {
      const msg =
        err instanceof ApiClientError
          ? `[${err.status} ${err.code ?? 'ERR'}] ${err.message}`
          : err instanceof Error
            ? err.message
            : 'Request failed';
      onBanner(msg, true);
      await onRefresh();
    }
  }

  async function handleExplain(targetKind: 'waterfall' | 'graph_node' | 'safety_guard', targetId: string) {
    try {
      const evIds = (attr?.evidence_links ?? []).map((e) => e.id).slice(0, 4);
      const res = await api.explainElement(inc.id, { targetKind, targetId, evidenceIds: evIds });
      setExplainBox(res);
    } catch (err) {
      onBanner(err instanceof Error ? err.message : 'Explain failed', true);
    }
  }

  function handleSelectEvidence(ev: EvidenceLinkDto) {
    if (!detail) return;
    const records = Object.values(detail.evidenceBundle).flat();
    const selectedRecord = records.find((record) =>
      [record['id'], record['externalId'], record['external_id'], record['metricName']]
        .some((value) => typeof value === 'string' && value === ev.id)
    );
    setDrawer({
      title: `${ev.kind.toUpperCase()} · ${ev.id}`,
      subtitle: ev.label,
      body: selectedRecord
        ? 'Selected telemetry record.'
        : 'No matching record was included in this incident response.',
      query: ev.query,
      ...(selectedRecord ? { jsonPayload: selectedRecord } : {}),
    });
  }

  const primaryAction = (() => {
    if (inc.status === 'AWAITING_APPROVAL' || (plan && plan.requires_approval && plan.approval_state === 'PENDING')) {
      return {
        label: t.approve,
        disabled: readOnlyDegraded,
        tooltip: readOnlyDegraded ? 'Read-only mode' : 'Approve plan',
        onClick: () => {
          if (!plan) return;
          const payload: ApprovalRequest = {
            plan_id: plan.id,
            decision: 'approve',
            actor: role,
            role,
            rationale: 'Verified evidence & blast radius',
          };
          void runMut(() => api.submitApproval(inc.id, payload), `Approved ${plan.id}`, 'EXECUTING');
        },
      };
    }
    if (inc.status === 'EXECUTING' || inc.status === 'PLANNING' || inc.status === 'ATTRIBUTED') {
      return {
        label: 'Execute Action',
        disabled: readOnlyDegraded || !plan,
        tooltip: readOnlyDegraded ? 'Read-only mode' : 'Run idempotent Saga',
        onClick: () => {
          if (!plan) return;
          const payload: ActionRequest = {
            plan_id: plan.id,
            action: plan.ladder_level,
            target: rev.target ?? 'DestinationRule/ledger-service',
            actor: role,
            role,
            idempotency_key: idempotencyKey,
          };
          void runMut(() => api.executeAction(inc.id, payload), `Executed ${idempotencyKey}`, 'VERIFYING');
        },
      };
    }
    if (inc.status === 'VERIFYING') {
      if (latestVer?.passed) {
        return {
          label: t.closeIncident,
          disabled: readOnlyDegraded,
          tooltip: 'Human closure',
          onClick: () =>
            void runMut(
              () =>
                api.closeIncident(inc.id, {
                  recovery_summary: 'Verified cause removed and SLO recovered',
                  actor: role,
                  role,
                }),
              `Closed ${inc.id}`,
              'RESOLVED'
            ),
        };
      }
      return {
        label: t.verify,
        disabled: readOnlyDegraded,
        tooltip: 'Record verification',
        onClick: () =>
          void runMut(
            () =>
              api.submitVerification(inc.id, {
                cause_removed: causeRemoved,
                observed_err_rate: Number(verifyErrRate),
                retry_still_elevating: retryStorm,
                hold_seconds: 120,
                hold_completed: true,
                actor: role,
              }),
            'Verification recorded'
          ),
      };
    }
    return null;
  })();

  const eventTypes = ['ALL', ...Array.from(new Set(detail.history.map((h) => h.event_type)))];
  const filteredHistory =
    historyFilter === 'ALL' ? detail.history : detail.history.filter((h) => h.event_type === historyFilter);
  const activeStep = trajectories[trajIdx];

  return (
    <div className="space-y-4">
      {/* 3-Second Summary Card */}
      <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-1)] p-4 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-mono text-base font-bold text-cyan-400">{inc.id}</span>
              <span
                className={`px-2.5 py-0.5 rounded-md text-xs font-mono font-bold ${
                  inc.severity === 'SEV-1'
                    ? 'bg-rose-500/20 text-rose-300 border border-rose-500/40'
                    : inc.severity === 'SEV-2'
                      ? 'bg-amber-500/20 text-amber-300 border border-amber-500/40'
                      : 'bg-slate-700/60 text-slate-300'
                }`}
              >
                {inc.severity}
              </span>
              <span className="px-2.5 py-0.5 rounded-md text-xs font-mono bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">
                {inc.status}
              </span>
              <span className="px-2.5 py-0.5 rounded-md text-xs font-mono bg-[var(--bg-surface-2)] text-[var(--text-muted)]">
                {inc.autonomy}
              </span>
            </div>
            <h2 className="text-base font-semibold">{inc.summary}</h2>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {primaryAction && (
              <button
                type="button"
                disabled={primaryAction.disabled}
                title={primaryAction.tooltip}
                onClick={primaryAction.onClick}
                className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 px-4 py-2 text-sm font-semibold text-white"
              >
                <ShieldCheck className="h-4 w-4" />
                {primaryAction.label}
              </button>
            )}
            <div className="inline-flex rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] p-0.5 text-xs font-mono">
              {(['L0', 'L1', 'L2', 'L3'] as AutonomyLevel[]).map((lvl) => (
                <button
                  key={lvl}
                  type="button"
                  disabled={readOnlyDegraded}
                  onClick={() =>
                    void runMut(
                      () => api.patchIncident(inc.id, { autonomy: lvl, actor: role }),
                      `Autonomy: ${lvl}`
                    )
                  }
                  className={`px-2.5 py-1.5 rounded ${inc.autonomy === lvl ? 'bg-purple-500/25 text-purple-300 font-bold' : 'text-[var(--text-muted)]'}`}
                >
                  {lvl}
                </button>
              ))}
            </div>
            <button
              type="button"
              disabled={readOnlyDegraded}
              onClick={() =>
                void runMut(
                  () => api.patchIncident(inc.id, { status: 'ESCALATED', actor: role, note: 'Human takeover' }),
                  `Escalated ${inc.id}`,
                  'ESCALATED'
                )
              }
              className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs font-semibold text-amber-300 hover:bg-amber-500/20 disabled:opacity-40"
            >
              Take Over
            </button>
          </div>
        </div>

        {inc.autonomy === 'L3' && (
          <div className="rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs text-amber-300">
            L3 is limited to the configured simulator here; no live Kubernetes or Git provider access is connected.
          </div>
        )}

        {/* 4 Key Scannable Stat Tiles */}
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] p-3">
            <div className="text-xs text-[var(--text-muted)]">User Error Rate</div>
            <div className="text-lg font-mono font-bold mt-0.5">{userErrPct}</div>
          </div>
          <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] p-3">
            <div className="text-xs text-[var(--text-muted)]">Burn Rate</div>
            <div className={`text-lg font-mono font-bold mt-0.5 ${Number(inc.burn_rate_short ?? 0) >= 14.4 ? 'text-rose-400' : 'text-emerald-400'}`}>
              {burnVal}
            </div>
          </div>
          <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] p-3">
            <div className="text-xs text-[var(--text-muted)]">Broken Object</div>
            <div className="text-sm font-mono font-semibold mt-1 truncate">
              {attr?.declined_insufficient ? 'Needs Review' : `${attr?.object_kind ?? '—'}/${attr?.object_name ?? '—'}`}
            </div>
          </div>
          <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] p-3">
            <div className="text-xs text-[var(--text-muted)]">Safety Gate</div>
            <div className={`text-sm font-mono font-semibold mt-1 ${blockedGuards.length > 0 ? 'text-rose-400' : 'text-emerald-400'}`}>
              {blockedGuards.length > 0 ? `${blockedGuards.length} Blocked` : 'Clear'}
            </div>
          </div>
        </div>
      </section>

      {/* Compact Security / Correlation Flags */}
      {(injections.length > 0 || joinGaps.length > 0) && (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
          {injections.map((inj, i) => (
            <div key={i} className="flex items-center gap-2 rounded-xl border border-amber-500/50 bg-amber-500/10 px-3.5 py-2.5 text-amber-300">
              <ShieldX className="h-4 w-4 shrink-0" />
              <span className="truncate">Injection ignored ({inj.id})</span>
            </div>
          ))}
          {joinGaps.length > 0 && (
            <button
              type="button"
              onClick={() =>
                setDrawer({
                  title: 'Telemetry Correlation Gaps',
                  body: joinGaps.map((g) => `• ${g.kind}: ${g.detail}`).join('\n'),
                })
              }
              className="flex items-center gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-1)] px-3.5 py-2.5 text-left text-[var(--text-muted)] hover:border-amber-500/40"
            >
              <AlertTriangle className="h-4 w-4 text-amber-400 shrink-0" />
              <span className="truncate">{joinGaps.length} telemetry blind spot(s) — click to inspect</span>
            </button>
          )}
        </div>
      )}

      {/* 1. Large Visual 8-Stage Pipeline */}
      <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-1)] p-5 space-y-3">
        <div className="flex items-center justify-between">
          <h3 className="text-base font-semibold">{t.stageFlow}</h3>
          <span className="text-xs font-mono text-[var(--text-muted)]">Click stage for detail</span>
        </div>
        <div className="grid grid-cols-2 sm:grid-cols-4 xl:grid-cols-8 gap-2.5">
          {stageNodes.map((st, idx) => (
            <button
              key={st.name}
              type="button"
              title={st.reason}
              onClick={() =>
                setDrawer({
                  title: `Stage ${idx + 1}: ${st.name}`,
                  subtitle: st.state.toUpperCase(),
                  body: st.reason,
                })
              }
              className={`relative flex flex-col justify-between rounded-xl border p-3.5 min-h-[82px] transition text-left ${
                st.state === 'done'
                  ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
                  : st.state === 'running'
                    ? 'border-cyan-500/60 bg-cyan-500/15 text-cyan-300 ring-1 ring-cyan-500/30'
                    : st.state === 'ended-here'
                      ? 'border-amber-500/60 bg-amber-500/15 text-amber-300'
                      : 'border-[var(--border-subtle)] bg-[var(--bg-surface-2)] text-[var(--text-muted)]'
              }`}
            >
              <div className="flex items-center justify-between w-full">
                <span className="font-mono text-xs font-bold opacity-75">0{idx + 1}</span>
                <ChevronRight className="h-4 w-4 shrink-0 opacity-60" />
              </div>
              <div className="text-sm font-semibold mt-1">{st.name}</div>
              <div className="text-xs font-mono opacity-80 mt-0.5">
                {st.state === 'done'
                  ? 'Done'
                  : st.state === 'running'
                    ? 'Active'
                    : st.state === 'ended-here'
                      ? 'Stopped'
                      : 'Next'}
              </div>
            </button>
          ))}
        </div>
      </section>

      {/* 2. Causal Graph */}
      <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-1)] p-4 space-y-3">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-semibold">{t.causalGraph}</h3>
          <span className="text-xs font-mono text-[var(--text-muted)]">
            {attr?.declined_insufficient ? 'Unattributed' : `${attr?.object_kind ?? '—'}/${attr?.object_name ?? '—'}`}
          </span>
        </div>
        <CausalGraph
          incident={inc}
          attribution={attr}
          services={servicesData?.services ?? []}
          dependencies={servicesData?.dependencies ?? []}
          evidenceBundle={detail.evidenceBundle}
          onSelectEvidence={handleSelectEvidence}
          onExplainNode={(nodeId) => void handleExplain('graph_node', nodeId)}
        />
      </section>

      {/* 3. Indicator Panel (2x2 Balanced Grid) */}
      <IndicatorCharts
        incident={inc}
        objective={objective}
        onExplainWaterfall={() => void handleExplain('waterfall', `${inc.service_id}-exclusions`)}
      />

      {explainBox && (
        <div className="rounded-xl border border-purple-500/40 bg-purple-500/10 p-4 text-sm space-y-1.5">
          <div className="flex items-center justify-between">
            <span className="inline-flex items-center gap-1.5 font-mono text-xs font-bold text-purple-300">
              <Sparkles className="h-3.5 w-3.5" /> ai · {explainBox.modelName} {explainBox.cached ? '(cached)' : ''}
            </span>
            <button type="button" onClick={() => setExplainBox(null)} className="text-xs text-[var(--text-muted)] hover:underline">
              Dismiss
            </button>
          </div>
          <p>{explainBox.explanation}</p>
        </div>
      )}

      {/* 4. AI Insight Card (<= 2 sentences, clean chips) */}
      <section className="rounded-xl border border-purple-500/30 bg-[var(--bg-surface-1)] p-4 space-y-3">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <span className="inline-flex items-center gap-1 rounded-full border border-purple-500/40 bg-purple-500/15 px-2.5 py-0.5 text-xs font-mono font-bold text-purple-300">
              <Bot className="h-3.5 w-3.5" /> ai
            </span>
            <h3 className="text-sm font-semibold">{t.aiInsight}</h3>
          </div>
          {attr?.previous_value && attr?.current_value && (
            <span className="text-xs font-mono text-rose-300 bg-rose-500/15 px-2.5 py-1 rounded-md">
              {attr.field_path}: {attr.previous_value} → {attr.current_value}
            </span>
          )}
        </div>

        {isAiUnavailable ? (
          <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-sm text-amber-300">
            {t.aiUnavailable}
          </div>
        ) : (
          <p className="text-sm leading-relaxed">
            {shortenNarrative(attr?.narrative ?? 'No attribution narrative recorded.')}
          </p>
        )}

        <div className="flex flex-wrap gap-2 text-xs">
          {(attr?.missing_evidence ?? []).map((m, idx) => (
            <span key={`unk-${idx}`} className="rounded-md border border-amber-500/40 bg-amber-500/10 px-2.5 py-1 font-mono text-amber-300">
              Unknown: {m}
            </span>
          ))}
          {(attr?.ruled_out ?? []).slice(0, 3).map((r, idx) => (
            <span key={`out-${idx}`} className="rounded-md border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1 text-emerald-300">
              Ruled out: {r.split(':')[0]}
            </span>
          ))}
        </div>

        {(inc.status === 'NEEDS_REVIEW' || attr?.declined_insufficient) && (
          <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] p-3 space-y-2 text-xs">
            <div className="font-semibold">Ask operator: Select root cause</div>
            <div className="flex flex-wrap gap-2">
              {[
                { label: 'DestinationRule/ledger-service', kind: 'DestinationRule', name: 'ledger-service', field: 'trafficPolicy.connectionPool.tcp.maxConnections' },
                { label: 'ExternalDependency/ledger-postgres-db', kind: 'ExternalDependency', name: 'ledger-postgres-db', field: 'db.connection_pool.active' },
                { label: 'Keep NEEDS_REVIEW', kind: 'decline', name: '', field: '' },
              ].map((opt) => (
                <button
                  key={opt.label}
                  type="button"
                  disabled={readOnlyDegraded}
                  onClick={() => {
                    if (opt.kind === 'decline') {
                      void runMut(
                        () =>
                          api.submitAttribution(inc.id, {
                            actor: role,
                            decline: true,
                            missing_evidence: ['Operator requested deeper evidence'],
                            ruled_out: attr?.ruled_out ?? [],
                            correction_note: 'Operator kept NEEDS_REVIEW',
                          }),
                        'Kept NEEDS_REVIEW'
                      );
                    } else {
                      void runMut(
                        () =>
                          api.submitAttribution(inc.id, {
                            object_kind: opt.kind,
                            object_name: opt.name,
                            field: opt.field,
                            actor: role,
                            ruled_out: attr?.ruled_out ?? [],
                            correction_note: `Operator selected ${opt.label}`,
                          }),
                        `Saved: ${opt.label}`
                      );
                    }
                  }}
                  className="rounded-lg border border-purple-500/40 bg-purple-500/10 px-3 py-1.5 font-mono hover:bg-purple-500/20 disabled:opacity-40"
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>
        )}
      </section>

      {/* 5. Plan & 7-Guard Safety Chain */}
      <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-1)] p-4 space-y-3 text-sm">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="font-semibold">{t.planAndSafety}</h3>
          {plan && (
            <div className="flex items-center gap-2 font-mono text-xs">
              <span className="px-2.5 py-1 rounded bg-[var(--bg-surface-2)]">{plan.idempotency_class}</span>
              <span className="px-2.5 py-1 rounded bg-[var(--bg-surface-2)]">
                {rev.target ? 'reversible' : 'check'}
              </span>
              <span className="px-2.5 py-1 rounded bg-[var(--bg-surface-2)]">{plan.approval_state}</span>
            </div>
          )}
        </div>

        {/* Ladder Stepper */}
        <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-2 font-mono text-xs">
          {LADDER_ORDER.map((lvl) => {
            const active = plan?.ladder_level === lvl;
            return (
              <div
                key={lvl}
                className={`rounded-lg border px-2.5 py-1.5 text-center truncate ${
                  active ? 'border-cyan-500 bg-cyan-500/20 text-cyan-300 font-bold' : 'border-[var(--border-subtle)] bg-[var(--bg-surface-2)] text-[var(--text-muted)]'
                }`}
              >
                {lvl}
              </div>
            );
          })}
        </div>

        {/* 7-Guard Safety Chain Strip (Clean responsive grid, click for full reason) */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 xl:grid-cols-7 gap-2">
          {GUARD_ORDER.map((g) => {
            const outcome = safetyChecks.find((s) => s.guardName === g.key);
            const passed = outcome ? outcome.passed : null;
            return (
              <div
                key={g.key}
                className={`rounded-lg border p-2.5 space-y-1.5 text-xs ${
                  passed === true
                    ? 'border-emerald-500/35 bg-emerald-500/10 text-emerald-300'
                    : passed === false
                      ? 'border-rose-500/50 bg-rose-500/15 text-rose-300'
                      : 'border-[var(--border-subtle)] bg-[var(--bg-surface-2)] text-[var(--text-muted)]'
                }`}
              >
                <div className="flex items-center justify-between gap-1 font-mono font-bold">
                  <span className="truncate">{g.label}</span>
                  <span>{passed === true ? '✓' : passed === false ? '✕' : '—'}</span>
                </div>
                <button
                  type="button"
                  onClick={() =>
                    setDrawer({
                      title: g.label,
                      subtitle: passed === true ? 'PASS' : passed === false ? 'BLOCKED' : 'NOT REACHED',
                      body: outcome?.reason ?? 'Guard not reached.',
                    })
                  }
                  className="block w-full text-left truncate opacity-85 hover:underline"
                >
                  {passed === true ? 'Passed' : passed === false ? (outcome?.reason ?? 'Blocked') : 'Skipped'}
                </button>
                <button
                  type="button"
                  onClick={() => void handleExplain('safety_guard', g.key)}
                  className="inline-flex items-center gap-1 rounded border border-purple-500/40 bg-purple-500/10 px-2 py-0.5 font-mono text-xs text-purple-300"
                >
                  <Sparkles className="h-3 w-3" /> ai
                </button>
              </div>
            );
          })}
        </div>

        {plan && (
          <div className="flex flex-wrap items-center gap-2 pt-1 text-xs">
            <button
              type="button"
              disabled={readOnlyDegraded}
              onClick={() => setEditingPlan((v) => !v)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] px-3 py-1.5 hover:opacity-90 disabled:opacity-40"
            >
              <Wrench className="h-3.5 w-3.5" /> {t.editPlan}
            </button>
            <button
              type="button"
              disabled={readOnlyDegraded}
              onClick={() =>
                void runMut(
                  () =>
                    api.submitApproval(inc.id, {
                      plan_id: plan.id,
                      decision: 'reject',
                      actor: role,
                      role,
                      rationale: 'Operator rejected',
                    }),
                  `Rejected ${plan.id}`,
                  'NEEDS_REVIEW'
                )
              }
              className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-1.5 text-rose-300 disabled:opacity-40"
            >
              {t.reject}
            </button>
            <button
              type="button"
              disabled={readOnlyDegraded}
              onClick={() =>
                void runMut(
                  () =>
                    api.executeAction(inc.id, {
                      plan_id: plan.id,
                      action: plan.ladder_level,
                      target: rev.target ?? 'DestinationRule/ledger-service',
                      actor: 'auto-agent',
                      idempotency_key: `unapproved-${inc.id}`,
                    }),
                  'Auto-agent executed'
                )
              }
              className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-1.5 text-amber-300 disabled:opacity-40"
            >
              Test sandbox action
            </button>
            <button
              type="button"
              disabled={readOnlyDegraded}
              onClick={() =>
                void runMut(
                  () =>
                    api.executeAction(inc.id, {
                      plan_id: plan.id,
                      action: plan.ladder_level,
                      target: rev.target ?? 'DestinationRule/ledger-service',
                      actor: role,
                      role,
                      idempotency_key: idempotencyKey,
                    }),
                  `Replayed ${idempotencyKey}`
                )
              }
              className="inline-flex items-center gap-1.5 rounded-lg border border-cyan-500/40 bg-cyan-500/10 px-3 py-1.5 text-cyan-300 disabled:opacity-40"
            >
              <RefreshCw className="h-3.5 w-3.5" /> Replay sandbox key
            </button>
          </div>
        )}

        {editingPlan && plan && (
          <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] p-3 grid grid-cols-1 md:grid-cols-4 gap-2 text-xs">
            <input value={editTarget} onChange={(e) => setEditTarget(e.target.value)} className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface-0)] px-2.5 py-1.5 font-mono" placeholder="Target" />
            <input value={editField} onChange={(e) => setEditField(e.target.value)} className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface-0)] px-2.5 py-1.5 font-mono" placeholder="Field" />
            <input value={editToVal} onChange={(e) => setEditToVal(e.target.value)} className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface-0)] px-2.5 py-1.5 font-mono" placeholder="Value" />
            <div className="flex gap-2">
              <input value={editNote} onChange={(e) => setEditNote(e.target.value)} className="flex-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface-0)] px-2.5 py-1.5" placeholder="Note" />
              <button
                type="button"
                onClick={() => {
                  void runMut(
                    () =>
                      api.createPlan(inc.id, {
                        ladder_level: plan.ladder_level,
                        target: editTarget,
                        field: editField,
                        to_value: editToVal,
                        idempotency_class: plan.idempotency_class,
                        edited_from_plan_id: plan.id,
                        edit_note: editNote,
                        actor: role,
                      }),
                    'Saved edited plan'
                  );
                  setEditingPlan(false);
                }}
                className="rounded-lg bg-emerald-600 px-3 py-1.5 text-white font-semibold"
              >
                Save
              </button>
            </div>
          </div>
        )}

        {detail.sagaSteps.length > 0 && (
          <div className="grid grid-cols-2 md:grid-cols-4 gap-2 font-mono text-xs">
            {detail.sagaSteps.map((st) => (
              <div key={st.id} className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] p-2.5 flex justify-between items-center">
                <span className="inline-flex items-center gap-1.5 truncate">
                  <GitPullRequest className="h-3.5 w-3.5 text-cyan-400 shrink-0" />
                  {st.step_order}. {st.step_name}
                </span>
                <span className={st.status === 'DONE' ? 'text-emerald-400 font-bold' : 'text-rose-400 font-bold'}>{st.status}</span>
              </div>
            ))}
          </div>
        )}

        {latestPullRequest && (
          <div className="rounded-lg border border-cyan-500/35 bg-cyan-500/10 px-3 py-2 text-xs">
            <div className="font-semibold text-cyan-300">
              Local PR {String(latestPullRequest['id'] ?? '—')} · {String(latestPullRequest['controllerStatus'] ?? 'PENDING')}
            </div>
            <div className="mt-1 font-mono text-[var(--text-muted)]">
              {String(latestPullRequest['filePath'] ?? '')} · {String(latestPullRequest['commitSha'] ?? '').slice(0, 8)}
            </div>
            <div className="mt-1 text-[var(--text-muted)]">Database record and local branch only; no GitHub request or live deploy.</div>
          </div>
        )}
      </section>

      {/* 6. Verify & Close + 7. Lifecycle */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 text-sm">
        <section className="lg:col-span-7 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-1)] p-4 space-y-3">
          <div className="flex items-center justify-between">
            <h3 className="font-semibold">{t.verifyAndClose}</h3>
            {latestVer && (
              <span className="inline-flex items-center gap-1 font-mono text-xs text-[var(--text-muted)]">
                <Clock className="h-3.5 w-3.5" /> Hold {latestVer.hold_seconds}s
              </span>
            )}
          </div>

          {inc.autonomy === 'L3' && !latestVer && (
            <p className="rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs text-amber-300">
              Simulator actions do not check live telemetry. Verify with current service measurements before closing.
            </p>
          )}

          <div className="grid grid-cols-2 gap-3 text-xs">
            <div
              className={`rounded-lg border p-3 flex items-center justify-between font-mono ${
                latestVer?.cause_removed
                  ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
                  : 'border-[var(--border-subtle)] bg-[var(--bg-surface-2)] text-[var(--text-muted)]'
              }`}
            >
              <span>{t.causeRemoved}</span>
              <span className="font-bold">{latestVer ? (latestVer.cause_removed ? 'YES' : 'NO') : '—'}</span>
            </div>
            <div
              className={`rounded-lg border p-3 flex items-center justify-between font-mono ${
                latestVer?.symptom_resolved
                  ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
                  : 'border-[var(--border-subtle)] bg-[var(--bg-surface-2)] text-[var(--text-muted)]'
              }`}
            >
              <span>{t.symptomResolved}</span>
              <span className="font-bold">{latestVer ? (latestVer.symptom_resolved ? 'YES' : 'NO') : '—'}</span>
            </div>
          </div>

          {latestVer && !latestVer.passed && latestVer.failure_reason && (
            <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-2.5 text-amber-300 font-mono text-xs">
              {latestVer.failure_reason}
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2.5 text-xs">
            <input
              value={verifyErrRate}
              onChange={(e) => setVerifyErrRate(e.target.value)}
              aria-label="Observed Error Rate"
              className="w-24 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] px-2.5 py-1.5 font-mono"
            />
            <label className="inline-flex items-center gap-1.5">
              <input type="checkbox" checked={causeRemoved} onChange={(e) => setCauseRemoved(e.target.checked)} />
              Cause fixed
            </label>
            <label className="inline-flex items-center gap-1.5">
              <input type="checkbox" checked={retryStorm} onChange={(e) => setRetryStorm(e.target.checked)} />
              Retry storm
            </label>
            <button
              type="button"
              disabled={readOnlyDegraded}
              onClick={() =>
                void runMut(
                  () =>
                    api.submitVerification(inc.id, {
                      cause_removed: causeRemoved,
                      observed_err_rate: Number(verifyErrRate),
                      retry_still_elevating: retryStorm,
                      hold_seconds: 120,
                      hold_completed: true,
                      actor: role,
                    }),
                  'Verification recorded'
                )
              }
              className="rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-3 py-1.5 text-emerald-300 font-semibold disabled:opacity-40"
            >
              {t.verify}
            </button>
            <button
              type="button"
              disabled={readOnlyDegraded || !latestVer?.passed || inc.status !== 'VERIFYING'}
              onClick={() =>
                void runMut(
                  () =>
                    api.closeIncident(inc.id, {
                      recovery_summary: 'Verified cause removed and SLO recovered',
                      actor: role,
                      role,
                    }),
                  `Closed ${inc.id}`,
                  'RESOLVED'
                )
              }
              className="inline-flex items-center gap-1.5 rounded-lg bg-cyan-600 hover:bg-cyan-500 disabled:opacity-40 px-3 py-1.5 text-white font-semibold"
            >
              <CheckCircle2 className="h-3.5 w-3.5" /> {t.closeIncident}
            </button>
            <button
              type="button"
              onClick={async () => {
                try {
                  const res = await api.generatePir(inc.id);
                  setDrawer({ title: `PIR · ${inc.id}`, body: res.markdown });
                } catch (err) {
                  onBanner(err instanceof Error ? err.message : 'PIR generation failed', true);
                }
              }}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] px-3 py-1.5"
            >
              <FileText className="h-3.5 w-3.5" /> PIR
            </button>
            {inc.status === 'RESOLVED' && (
              <button
                type="button"
                disabled={readOnlyDegraded}
                onClick={() =>
                  void runMut(
                    () => api.reopenIncident(inc.id, { reason: 'Recurrence check', actor: role }),
                    `Reopened ${inc.id}`,
                    'ATTRIBUTING'
                  )
                }
                className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-1.5 text-amber-300 font-semibold disabled:opacity-40"
              >
                Reopen
              </button>
            )}
          </div>
        </section>

        <section className="lg:col-span-5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-1)] p-4 space-y-3">
          <h3 className="font-semibold">{t.lifecycle}</h3>
          <div className="flex flex-wrap gap-2 font-mono text-xs">
            {(Object.keys(VALID_NEXT) as IncidentStatus[]).map((st) => {
              const isCurrent = inc.status === st;
              const isValidNext = VALID_NEXT[inc.status]?.includes(st) ?? false;
              return (
                <span
                  key={st}
                  className={`px-2.5 py-1 rounded-md border ${
                    isCurrent
                      ? 'border-emerald-400 bg-emerald-500/20 text-emerald-300 font-bold'
                      : isValidNext
                        ? 'border-cyan-500/40 bg-cyan-500/10 text-cyan-300'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-surface-2)] text-[var(--text-muted)] opacity-60'
                  }`}
                >
                  {st}
                </span>
              );
            })}
          </div>
        </section>
      </div>

      {/* 8. History Timeline & 9. Agent Trajectory */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 text-sm">
        <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-1)] p-4 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 font-semibold">
              <History className="h-4 w-4 text-emerald-400" />
              {t.history} ({filteredHistory.length})
            </div>
            <select
              value={historyFilter}
              onChange={(e) => setHistoryFilter(e.target.value)}
              className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] px-2.5 py-1 font-mono text-xs"
            >
              {eventTypes.map((et) => (
                <option key={et} value={et}>
                  {et}
                </option>
              ))}
            </select>
          </div>

          <div className="max-h-72 overflow-y-auto space-y-2 pr-1">
            {filteredHistory.map((h) => {
              const key = String(h.seq);
              const isOpen = expandedSeq === key;
              return (
                <div
                  key={key}
                  className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] p-3 font-mono text-xs space-y-1"
                >
                  <div className="flex items-center justify-between text-[var(--text-muted)]">
                    <span className="text-cyan-400 font-bold">{h.event_type}</span>
                    <span>{formatBst(h.occurred_at)}</span>
                  </div>
                  <div className="line-clamp-2">{h.note}</div>
                  <div className="flex items-center justify-between text-[var(--text-muted)]">
                    <span>{h.actor}</span>
                    {(h.before_values || h.after_values) && (
                      <button
                        type="button"
                        onClick={() => setExpandedSeq(isOpen ? null : key)}
                        className="text-cyan-400 hover:underline"
                      >
                        {isOpen ? 'Hide diff' : 'Diff'}
                      </button>
                    )}
                  </div>
                  {isOpen && (
                    <pre className="mt-1.5 rounded bg-[var(--bg-surface-0)] p-2.5 text-xs overflow-x-auto">
                      {JSON.stringify({ before: h.before_values, after: h.after_values }, null, 2)}
                    </pre>
                  )}
                </div>
              );
            })}
          </div>
        </section>

        <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-1)] p-4 space-y-3">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2 font-semibold">
              <Bot className="h-4 w-4 text-purple-400" />
              {t.trajectory} ({trajectories.length})
            </div>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => {
                  if (!playingTraj && trajIdx >= trajectories.length - 1) setTrajIdx(0);
                  setPlayingTraj((p) => !p);
                }}
                className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] p-1.5"
                title="Play/Pause"
              >
                {playingTraj ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
              </button>
              <button
                type="button"
                onClick={() => setTrajIdx((i) => Math.min(Math.max(0, trajectories.length - 1), i + 1))}
                className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] p-1.5"
                title="Step"
              >
                <SkipForward className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>

          {trajectories.length > 0 && (
            <input
              type="range"
              min={0}
              max={trajectories.length - 1}
              value={trajIdx}
              onChange={(e) => setTrajIdx(Number(e.target.value))}
              className="w-full accent-purple-500"
            />
          )}

          <div className="max-h-60 overflow-y-auto space-y-2 pr-1">
            {trajectories.slice(0, trajIdx + 1).map((step, i) => (
              <div
                key={step.id}
                className={`rounded-lg border p-3 font-mono text-xs space-y-1 ${
                  step.guardrail_status === 'REJECTED'
                    ? 'border-rose-500/50 bg-rose-500/15 text-rose-300'
                    : step.guardrail_status === 'FLAGGED'
                      ? 'border-amber-500/50 bg-amber-500/15 text-amber-300'
                      : i === trajIdx
                        ? 'border-purple-500/50 bg-purple-500/10'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-surface-2)]'
                }`}
              >
                <div className="flex justify-between font-bold">
                  <span>
                    #{step.step_number} {step.role_prompt} · {step.tool_name ?? 'guard'}
                  </span>
                  <span>
                    {step.guardrail_layer?.toUpperCase()} : {step.guardrail_status}
                  </span>
                </div>
                <div className="line-clamp-2">{step.reasoning_summary}</div>
                {step.guardrail_reason && <div className="text-rose-300">{step.guardrail_reason}</div>}
                <div className="text-[var(--text-muted)]">
                  {step.duration_ms}ms · {step.tokens_used} tok {step.model_name ? `· ${step.model_name}` : ''}
                </div>
              </div>
            ))}
          </div>
          {activeStep && (
            <div className="text-xs font-mono text-[var(--text-muted)]">
              Digest: {activeStep.input_digest}
            </div>
          )}
        </section>
      </div>

      {/* Progressive Disclosure Side Drawer */}
      {drawer && (
        <div className="fixed inset-0 z-50 flex justify-end bg-black/50" onClick={() => setDrawer(null)}>
          <aside
            className="w-full max-w-lg h-full bg-[var(--bg-surface-1)] border-l border-[var(--border-subtle)] p-5 overflow-y-auto space-y-4"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-2">
              <div>
                <h3 className="text-base font-bold">{drawer.title}</h3>
                {drawer.subtitle && <div className="text-xs text-[var(--text-muted)] mt-0.5">{drawer.subtitle}</div>}
              </div>
              <button type="button" onClick={() => setDrawer(null)} className="rounded p-1.5 hover:bg-[var(--bg-surface-2)]">
                <X className="h-4 w-4" />
              </button>
            </div>
            {drawer.query && (
              <div className="rounded-lg border border-cyan-500/30 bg-cyan-500/10 p-3 font-mono text-xs text-cyan-300">
                {drawer.query}
              </div>
            )}
            <pre className="whitespace-pre-wrap text-sm font-mono rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-0)] p-3.5">
              {drawer.body}
            </pre>
            {drawer.jsonPayload !== undefined && (
              <pre className="whitespace-pre-wrap text-xs font-mono rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-0)] p-3.5 max-h-96 overflow-y-auto">
                {JSON.stringify(drawer.jsonPayload, null, 2)}
              </pre>
            )}
          </aside>
        </div>
      )}
    </div>
  );
}
