'use client';
import React, { useState } from 'react';
import { apiFetch, formatBst } from '@/lib/api';
import {
  AlertTriangle,
  Bot,
  CheckCircle2,
  FileText,
  GitPullRequest,
  History,
  Link as LinkIcon,
  Play,
  ShieldCheck,
  ShieldX,
} from 'lucide-react';

const LIFECYCLE_STEPS = [
  'DETECTED',
  'ATTRIBUTING',
  'ATTRIBUTED',
  'PLANNING',
  'AWAITING_APPROVAL',
  'EXECUTING',
  'VERIFYING',
  'RESOLVED',
];

export function IncidentWorkspace({
  detail,
  role,
  onRefresh,
  onBanner,
}: {
  detail: any;
  role: string;
  onRefresh: () => Promise<void>;
  onBanner: (msg: string, isError?: boolean) => void;
}) {
  const [tab, setTab] = useState<'attribution' | 'safety' | 'verify' | 'trajectory'>('attribution');
  const [selectedEvidence, setSelectedEvidence] = useState<any | null>(null);
  const [corrObj, setCorrObj] = useState('');
  const [corrField, setCorrField] = useState('');
  const [corrNote, setCorrNote] = useState('');
  const [verifyErrRate, setVerifyErrRate] = useState('0.0005');
  const [causeRemoved, setCauseRemoved] = useState(true);
  const [retryStorm, setRetryStorm] = useState(false);
  const [pirMarkdown, setPirMarkdown] = useState<string | null>(null);

  if (!detail?.incident) {
    return (
      <div className="rounded-xl border border-slate-800 bg-slate-900/50 p-8 text-center text-sm text-slate-400">
        Select an incident from the left list or replay a scenario above.
      </div>
    );
  }

  const inc = detail.incident;
  const attr = detail.attributions?.[0];
  const plan = detail.plans?.[0];
  const rev = plan?.reversibility ?? {};
  const safetyChecks: any[] = plan?.safety_checks ?? [];
  const breakdown = inc.exclusions_breakdown ?? {};
  const joinGaps: any[] = breakdown.joinGaps ?? [];
  const injectionDetections: any[] = breakdown.injectionDetections ?? [];
  const missingStats: string[] = breakdown.missingStats ?? [];
  const idempotencyKey = `remediate-${inc.id}-${plan?.id ?? 'default'}`;

  async function runAction(fn: () => Promise<any>, okMsg: string) {
    try {
      const res = await fn();
      onBanner(okMsg + (res?.servedByInstance ? ` [served by ${res.servedByInstance}]` : ''));
      await onRefresh();
    } catch (e: any) {
      onBanner(`${e.status ? `[${e.status} ${e.code}] ` : ''}${e.message}${e.detail ? ` — ${e.detail}` : ''}`, true);
      await onRefresh();
    }
  }

  return (
    <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4 space-y-4">
      {/* Header + Lifecycle Stepper */}
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-800 pb-3">
        <div>
          <div className="flex items-center gap-2">
            <span className="font-mono text-sm font-bold text-cyan-300">{inc.id}</span>
            <span
              className={`px-2 py-0.5 rounded text-xs font-mono font-bold ${
                inc.severity === 'SEV-1'
                  ? 'bg-rose-500/20 text-rose-300 border border-rose-500/40'
                  : inc.severity === 'SEV-2'
                    ? 'bg-amber-500/20 text-amber-300 border border-amber-500/40'
                    : 'bg-slate-700 text-slate-200'
              }`}
            >
              {inc.severity}
            </span>
            <span className="px-2 py-0.5 rounded text-xs font-mono bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">
              {inc.status}
            </span>
            <span className="px-2 py-0.5 rounded text-xs font-mono bg-violet-500/15 text-violet-300 border border-violet-500/30">
              Autonomy: {inc.autonomy}
            </span>
            <span className="px-2 py-0.5 rounded text-xs font-mono bg-slate-800 text-slate-300">
              Processing: {inc.processing_state}
            </span>
          </div>
          <h2 className="text-base font-semibold text-slate-100 mt-1">{inc.summary}</h2>
          <p className="text-xs text-slate-400">{inc.severity_reason}</p>
        </div>

        <div className="flex items-center gap-2 text-xs">
          <span className="text-slate-400">Autonomy:</span>
          {(['L0', 'L1', 'L2', 'L3'] as const).map((lvl) => (
            <button
              key={lvl}
              onClick={() =>
                runAction(
                  () => apiFetch(`/api/incidents/${inc.id}`, { method: 'PATCH', body: JSON.stringify({ autonomy: lvl, actor: role }) }),
                  `Incident ${inc.id} autonomy set to ${lvl}`
                )
              }
              className={`px-2 py-1 rounded border font-mono ${
                inc.autonomy === lvl ? 'border-violet-500 bg-violet-500/20 text-violet-200' : 'border-slate-700 bg-slate-800 text-slate-300'
              }`}
            >
              {lvl}
            </button>
          ))}
          <button
            onClick={() =>
              runAction(
                () => apiFetch(`/api/incidents/${inc.id}`, { method: 'PATCH', body: JSON.stringify({ status: 'ESCALATED', actor: role, note: 'Human took over running agent' }) }),
                `Operator took over ${inc.id}`
              )
            }
            className="px-2.5 py-1 rounded border border-amber-500/40 bg-amber-500/10 text-amber-200 hover:bg-amber-500/20"
          >
            Take Over
          </button>
        </div>
      </div>

      {/* Lifecycle Stepper */}
      <div className="flex flex-wrap items-center gap-1.5 text-[11px] font-mono">
        {LIFECYCLE_STEPS.map((st) => (
          <span
            key={st}
            className={`px-2 py-0.5 rounded border ${
              inc.status === st
                ? 'border-emerald-400 bg-emerald-500/20 text-emerald-200 font-bold'
                : 'border-slate-800 bg-slate-950/60 text-slate-500'
            }`}
          >
            {st}
          </span>
        ))}
        {(inc.status === 'NEEDS_REVIEW' || inc.status === 'ESCALATED') && (
          <span className="px-2 py-0.5 rounded border border-rose-400 bg-rose-500/20 text-rose-200 font-bold">
            {inc.status}
          </span>
        )}
      </div>

      {/* Prompt Injection / Join Gap Alerts */}
      {(injectionDetections.length > 0 || joinGaps.length > 0 || missingStats.length > 0) && (
        <div className="space-y-1.5 text-xs">
          {injectionDetections.map((inj, i) => (
            <div key={i} className="flex items-center gap-2 rounded border border-rose-500/50 bg-rose-500/10 px-3 py-1.5 text-rose-200">
              <ShieldX className="h-4 w-4 shrink-0" />
              <span>
                <strong>Prompt Injection Flagged ({inj.source} {inj.id}):</strong> Untrusted instruction ignored &amp; quarantined —{' '}
                <code className="font-mono">{inj.snippet}</code>
              </span>
            </div>
          ))}
          {joinGaps.length > 0 && (
            <div className="flex items-center gap-2 rounded border border-amber-500/40 bg-amber-500/10 px-3 py-1.5 text-amber-200">
              <AlertTriangle className="h-4 w-4 shrink-0" />
              <span>
                <strong>Correlation Gaps ({joinGaps.length}):</strong> {joinGaps.map((g) => g.detail).join(' | ')}
              </span>
            </div>
          )}
          {missingStats.length > 0 && (
            <div className="rounded border border-slate-700 bg-slate-950 px-3 py-1.5 text-slate-300">
              <strong>Unavailable Proxy Stats:</strong> {missingStats.join(', ')}
            </div>
          )}
        </div>
      )}

      {/* Sub-navigation Tabs */}
      <div className="flex flex-wrap gap-2 border-b border-slate-800 pb-2 text-xs">
        {[
          { id: 'attribution', label: '1. Attribution & Evidence (R2/R9/R10)' },
          { id: 'safety', label: '2. Safety Gate & Remediate (R3/R4/R5/R11)' },
          { id: 'verify', label: '3. Verify & Closure Gate (R6/R12)' },
          { id: 'trajectory', label: `4. Agent Trajectory & Audit (${detail.history?.length ?? 0})` },
        ].map((t) => (
          <button
            key={t.id}
            onClick={() => setTab(t.id as any)}
            className={`px-3 py-1.5 rounded-lg font-medium transition ${
              tab === t.id ? 'bg-cyan-500/20 text-cyan-200 border border-cyan-500/40' : 'bg-slate-800/70 text-slate-400 hover:text-slate-200'
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {/* TAB 1: Attribution & Evidence */}
      {tab === 'attribution' && attr && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 text-xs">
          <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-3 space-y-2.5">
            <div className="flex justify-between items-center">
              <span className="font-semibold text-slate-200">Attributed Cause</span>
              <span className="font-mono text-[11px] text-slate-400">proposed_by={attr.proposed_by}</span>
            </div>

            {attr.declined_insufficient ? (
              <div className="rounded border border-amber-500/40 bg-amber-500/10 p-2.5 text-amber-200">
                <div className="font-semibold">Declined to Attribute (Calibrated Uncertainty)</div>
                <ul className="list-disc ml-4 mt-1 space-y-0.5">
                  {(attr.missing_evidence ?? []).map((m: string, i: number) => (
                    <li key={i}>{m}</li>
                  ))}
                </ul>
              </div>
            ) : (
              <div className="grid grid-cols-2 gap-2 font-mono bg-slate-900 p-2.5 rounded border border-slate-800">
                <div>
                  <span className="text-slate-400 block">Object</span>
                  <span className="text-emerald-300 font-semibold">{attr.object_kind}/{attr.object_name}</span>
                </div>
                <div>
                  <span className="text-slate-400 block">Commit / Event</span>
                  <span className="text-cyan-300">{attr.commit_sha ?? 'N/A'}</span>
                </div>
                <div className="col-span-2">
                  <span className="text-slate-400 block">Field &amp; Delta</span>
                  <span className="text-slate-100">{attr.field_path}: </span>
                  <span className="text-amber-300">{attr.previous_value}</span> →{' '}
                  <span className="text-rose-300">{attr.current_value}</span>
                </div>
              </div>
            )}

            <p className="text-slate-300 leading-relaxed">{attr.narrative}</p>

            <div>
              <div className="font-semibold text-slate-400 mb-1">Ruled-Out Alternatives:</div>
              <ul className="list-disc ml-4 text-slate-300 space-y-0.5">
                {(attr.ruled_out ?? []).map((r: string, i: number) => (
                  <li key={i}>{r}</li>
                ))}
              </ul>
            </div>

            {(attr.candidates_ranked ?? []).length > 1 && (
              <div>
                <div className="font-semibold text-slate-400 mb-1">Ranked Candidates (Mechanism Scoring):</div>
                <div className="space-y-1 font-mono">
                  {(attr.candidates_ranked as any[]).map((c) => (
                    <div key={c.rank} className="rounded bg-slate-900 px-2 py-1 border border-slate-800">
                      #{c.rank} [{c.score}pts] {c.objectKind}/{c.objectName} ({c.authorshipDetail})
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>

          <div className="space-y-3">
            {/* Clickable Evidence Links */}
            <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-3 space-y-2">
              <div className="font-semibold text-slate-200">Evidence Links (Click to Inspect Query &amp; Raw Record)</div>
              <div className="flex flex-wrap gap-1.5">
                {(attr.evidence_links ?? []).map((ev: any, idx: number) => (
                  <button
                    key={idx}
                    onClick={() => setSelectedEvidence(ev)}
                    className="inline-flex items-center gap-1 rounded border border-cyan-500/30 bg-cyan-500/10 px-2 py-1 font-mono text-cyan-200 hover:bg-cyan-500/20"
                  >
                    <LinkIcon className="h-3 w-3" /> {ev.kind.toUpperCase()}: {ev.id}
                  </button>
                ))}
              </div>
              {selectedEvidence && (
                <div className="rounded border border-slate-700 bg-slate-900 p-2.5 font-mono text-[11px] space-y-1">
                  <div className="text-emerald-300">{selectedEvidence.label}</div>
                  <div className="text-slate-400">Query: {selectedEvidence.query}</div>
                </div>
              )}
            </div>

            {/* Operator Attribution Confirm / Correct (R14) */}
            <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-3 space-y-2">
              <div className="font-semibold text-slate-200">Operator Confirm / Correct Attribution (R14 Learning)</div>
              <div className="grid grid-cols-2 gap-2">
                <input
                  value={corrObj}
                  onChange={(e) => setCorrObj(e.target.value)}
                  placeholder={`Object (default: ${attr.object_name ?? 'ledger-service'})`}
                  className="rounded border border-slate-700 bg-slate-900 px-2 py-1 text-xs"
                />
                <input
                  value={corrField}
                  onChange={(e) => setCorrField(e.target.value)}
                  placeholder={`Field (default: ${attr.field_path ?? 'maxConnections'})`}
                  className="rounded border border-slate-700 bg-slate-900 px-2 py-1 text-xs"
                />
              </div>
              <input
                value={corrNote}
                onChange={(e) => setCorrNote(e.target.value)}
                placeholder="Correction note or confirmation rationale..."
                className="w-full rounded border border-slate-700 bg-slate-900 px-2 py-1 text-xs"
              />
              <div className="flex gap-2">
                <button
                  onClick={() =>
                    runAction(
                      () =>
                        apiFetch(`/api/incidents/${inc.id}/attribution`, {
                          method: 'POST',
                          body: JSON.stringify({
                            object_kind: attr.object_kind ?? 'DestinationRule',
                            object_name: corrObj || attr.object_name || 'ledger-service',
                            field: corrField || attr.field_path || 'trafficPolicy.connectionPool.tcp.maxConnections',
                            previous_value: attr.previous_value ?? '200',
                            current_value: attr.current_value ?? '20',
                            change_event: attr.commit_sha ?? 'manual',
                            actor: role,
                            ruled_out: attr.ruled_out ?? [],
                            correction_note: corrNote || 'Confirmed by operator',
                          }),
                        }),
                      'Attribution confirmed/corrected and recorded for R14 calibration'
                    )
                  }
                  className="px-3 py-1 rounded bg-emerald-600 hover:bg-emerald-500 text-white font-medium"
                >
                  Confirm / Save Correction
                </button>
                <button
                  onClick={() =>
                    runAction(
                      () =>
                        apiFetch(`/api/incidents/${inc.id}/attribution`, {
                          method: 'POST',
                          body: JSON.stringify({
                            actor: role,
                            decline: true,
                            missing_evidence: ['Operator requested deeper trace evidence'],
                            correction_note: corrNote || 'Moved to NEEDS_REVIEW by operator',
                          }),
                        }),
                      'Attribution declined -> NEEDS_REVIEW'
                    )
                  }
                  className="px-3 py-1 rounded border border-amber-500/40 bg-amber-500/10 text-amber-200"
                >
                  Decline (NEEDS_REVIEW)
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* TAB 2: Safety Gate & Remediation */}
      {tab === 'safety' && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 text-xs">
          <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-3 space-y-2">
            <div className="font-semibold text-slate-200">Chain-of-Responsibility Safety Gate (R4)</div>
            {!plan ? (
              <p className="text-slate-400">No remediation plan generated for this incident.</p>
            ) : (
              <>
                <div className="grid grid-cols-3 gap-2 font-mono bg-slate-900 p-2 rounded border border-slate-800">
                  <div>
                    <span className="text-slate-400 block">Ladder Level</span>
                    <span className="text-cyan-300 font-bold">{plan.ladder_level}</span>
                  </div>
                  <div>
                    <span className="text-slate-400 block">Idempotency</span>
                    <span className="text-emerald-300">{plan.idempotency_class}</span>
                  </div>
                  <div>
                    <span className="text-slate-400 block">Approval State</span>
                    <span className="text-amber-300 font-bold">{plan.approval_state}</span>
                  </div>
                </div>

                <div className="space-y-1">
                  {safetyChecks.map((sc, idx) => (
                    <div
                      key={idx}
                      className={`flex items-start justify-between rounded border px-2 py-1.5 ${
                        sc.passed ? 'border-emerald-500/20 bg-emerald-500/5 text-emerald-200' : 'border-rose-500/40 bg-rose-500/10 text-rose-200'
                      }`}
                    >
                      <div>
                        <span className="font-mono font-semibold">{sc.guardName}</span>
                        <div className="text-[11px] opacity-90">{sc.reason}</div>
                      </div>
                      <span className="font-mono font-bold ml-2">{sc.passed ? 'PASS' : 'HOLD'}</span>
                    </div>
                  ))}
                </div>
              </>
            )}
          </div>

          <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-3 space-y-3">
            <div className="font-semibold text-slate-200">Human Approval, Saga Execution &amp; Replay Test (R5, R11, R17)</div>
            {plan && (
              <>
                <div className="flex flex-wrap gap-2">
                  <button
                    onClick={() =>
                      runAction(
                        () =>
                          apiFetch(`/api/incidents/${inc.id}/approvals`, {
                            method: 'POST',
                            body: JSON.stringify({
                              plan_id: plan.id,
                              decision: 'approve',
                              actor: role,
                              role,
                              rationale: 'Verified evidence & blast radius; approved by operator',
                            }),
                          }),
                        `Plan ${plan.id} approved`
                      )
                    }
                    className="inline-flex items-center gap-1 px-3 py-1.5 rounded bg-emerald-600 hover:bg-emerald-500 text-white font-medium"
                  >
                    <ShieldCheck className="h-3.5 w-3.5" /> Approve Plan
                  </button>
                  <button
                    onClick={() =>
                      runAction(
                        () =>
                          apiFetch(`/api/incidents/${inc.id}/approvals`, {
                            method: 'POST',
                            body: JSON.stringify({
                              plan_id: plan.id,
                              decision: 'timeout',
                              actor: 'approval-timer',
                              role: 'system',
                              rationale: 'Approval window expired (10m) — never auto-approves',
                            }),
                          }),
                        `Approval timed out -> ESCALATED`
                      )
                    }
                    className="px-3 py-1.5 rounded border border-amber-500/40 bg-amber-500/10 text-amber-200"
                  >
                    Simulate Timeout (Escalate)
                  </button>
                  <button
                    onClick={() =>
                      runAction(
                        () =>
                          apiFetch(`/api/incidents/${inc.id}/actions`, {
                            method: 'POST',
                            body: JSON.stringify({
                              plan_id: plan.id,
                              action: plan.ladder_level,
                              target: rev.target ?? 'DestinationRule/ledger-service',
                              actor: 'auto-agent',
                              idempotency_key: `unapproved-test-${inc.id}`,
                            }),
                          }),
                        'Auto-agent executed'
                      )
                    }
                    className="px-3 py-1.5 rounded border border-rose-500/40 bg-rose-500/10 text-rose-200"
                  >
                    Test Auto-Agent Refusal (409)
                  </button>
                </div>

                <div className="flex flex-wrap gap-2 pt-2 border-t border-slate-800">
                  <button
                    onClick={() =>
                      runAction(
                        () =>
                          apiFetch(`/api/incidents/${inc.id}/actions`, {
                            method: 'POST',
                            body: JSON.stringify({
                              plan_id: plan.id,
                              action: plan.ladder_level,
                              target: rev.target ?? 'DestinationRule/ledger-service',
                              actor: role,
                              role,
                              idempotency_key: idempotencyKey,
                            }),
                          }),
                        `Executed remediation (or suppressed replay cleanly)`
                      )
                    }
                    className="inline-flex items-center gap-1 px-3 py-1.5 rounded bg-cyan-600 hover:bg-cyan-500 text-white font-medium"
                  >
                    <Play className="h-3.5 w-3.5" /> Execute / Replay Same Idempotency Key
                  </button>
                  <span className="text-[11px] font-mono text-slate-400 self-center">
                    key: {idempotencyKey}
                  </span>
                </div>

                {(detail.sagaSteps ?? []).length > 0 && (
                  <div className="space-y-1 pt-2 border-t border-slate-800">
                    <div className="font-semibold text-slate-300 flex items-center gap-1">
                      <GitPullRequest className="h-3.5 w-3.5 text-cyan-400" /> Saga Execution Steps
                    </div>
                    {detail.sagaSteps.map((st: any) => (
                      <div key={st.id} className="flex justify-between font-mono rounded bg-slate-900 px-2 py-1 border border-slate-800">
                        <span>{st.step_order}. {st.step_name} (undo: {st.compensation_cmd})</span>
                        <span className={st.status === 'DONE' ? 'text-emerald-400' : 'text-rose-400'}>{st.status}</span>
                      </div>
                    ))}
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      )}

      {/* TAB 3: Verify & Closure Gate */}
      {tab === 'verify' && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 text-xs">
          <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-3 space-y-2.5">
            <div className="font-semibold text-slate-200">R6 / R12 Two-Phase Verification (Cause Removed vs Symptom Resolved)</div>
            <div className="grid grid-cols-2 gap-2">
              <label className="space-y-1">
                <span className="text-slate-400 block">Post-Action Error Rate</span>
                <input
                  value={verifyErrRate}
                  onChange={(e) => setVerifyErrRate(e.target.value)}
                  className="w-full rounded border border-slate-700 bg-slate-900 px-2 py-1 font-mono"
                />
              </label>
              <div className="flex flex-col justify-end gap-1">
                <label className="flex items-center gap-2">
                  <input type="checkbox" checked={causeRemoved} onChange={(e) => setCauseRemoved(e.target.checked)} />
                  Cause Removed
                </label>
                <label className="flex items-center gap-2">
                  <input type="checkbox" checked={retryStorm} onChange={(e) => setRetryStorm(e.target.checked)} />
                  Retry Storm Still Active (Scenario M)
                </label>
              </div>
            </div>
            <button
              onClick={() =>
                runAction(
                  () =>
                    apiFetch(`/api/incidents/${inc.id}/verification`, {
                      method: 'POST',
                      body: JSON.stringify({
                        cause_removed: causeRemoved,
                        observed_err_rate: Number(verifyErrRate),
                        retry_still_elevating: retryStorm,
                        hold_completed: true,
                        actor: role,
                      }),
                    }),
                  'Verification recorded'
                )
              }
              className="px-3 py-1.5 rounded bg-emerald-600 hover:bg-emerald-500 text-white font-medium"
            >
              Record Verification
            </button>

            {(detail.verifications ?? []).map((v: any) => (
              <div key={v.id} className="rounded border border-slate-800 bg-slate-900 p-2 font-mono">
                cause_removed={String(v.cause_removed)} | symptom_resolved={String(v.symptom_resolved)} | passed={String(v.passed)}
                {v.failure_reason && <div className="text-rose-300 mt-0.5">{v.failure_reason}</div>}
              </div>
            ))}
          </div>

          <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-3 space-y-2.5">
            <div className="font-semibold text-slate-200">Human Closure Gate (Refuses Without Verification)</div>
            <p className="text-slate-400">
              Error Budget Consumed: <span className="font-mono text-amber-300">{(Number(inc.error_budget_consumed) * 100).toFixed(3)}%</span> | Remaining:{' '}
              <span className="font-mono text-emerald-300">{(Number(inc.error_budget_remaining) * 100).toFixed(3)}%</span>
            </p>
            <div className="flex flex-wrap gap-2">
              <button
                onClick={() =>
                  runAction(
                    () =>
                      apiFetch(`/api/incidents/${inc.id}/closure`, {
                        method: 'POST',
                        body: JSON.stringify({
                          recovery_summary: 'Indicator recovered within 99.9% objective after hold period',
                          actor: role,
                          role,
                        }),
                      }),
                    `Incident ${inc.id} CLOSED (RESOLVED)`
                  )
                }
                className="inline-flex items-center gap-1 px-3 py-1.5 rounded bg-cyan-600 hover:bg-cyan-500 text-white font-medium"
              >
                <CheckCircle2 className="h-3.5 w-3.5" /> Close Incident
              </button>
              {inc.status === 'RESOLVED' && (
                <button
                  onClick={() =>
                    runAction(
                      () =>
                        apiFetch(`/api/incidents/${inc.id}/reopen`, {
                          method: 'POST',
                          body: JSON.stringify({ reason: 'Symptom recurred after closure', actor: role }),
                        }),
                      `Incident ${inc.id} reopened (prior closure preserved)`
                    )
                  }
                  className="px-3 py-1.5 rounded border border-amber-500/40 bg-amber-500/10 text-amber-200"
                >
                  Reopen Incident
                </button>
              )}
              <button
                onClick={async () => {
                  const res = await apiFetch(`/api/incidents/${inc.id}/pir`, { method: 'POST' });
                  setPirMarkdown(res.markdown);
                }}
                className="inline-flex items-center gap-1 px-3 py-1.5 rounded border border-slate-700 bg-slate-800 text-slate-200"
              >
                <FileText className="h-3.5 w-3.5" /> Generate PIR
              </button>
            </div>

            {pirMarkdown && (
              <pre className="rounded border border-slate-700 bg-slate-900 p-2 font-mono text-[11px] whitespace-pre-wrap max-h-48 overflow-y-auto">
                {pirMarkdown}
              </pre>
            )}
          </div>
        </div>
      )}

      {/* TAB 4: Agent Trajectory & Immutable History */}
      {tab === 'trajectory' && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 text-xs">
          <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-3 space-y-2 max-h-80 overflow-y-auto">
            <div className="font-semibold text-slate-200 flex items-center gap-1.5">
              <Bot className="h-4 w-4 text-violet-400" /> Bounded Agent Trajectory (R15/R16)
            </div>
            {(detail.trajectories ?? []).map((t: any) => (
              <div
                key={t.id}
                className={`rounded border p-2 font-mono ${
                  t.guardrail_status === 'REJECTED'
                    ? 'border-rose-500/40 bg-rose-500/10 text-rose-200'
                    : t.guardrail_status === 'FLAGGED'
                      ? 'border-amber-500/40 bg-amber-500/10 text-amber-200'
                      : 'border-slate-800 bg-slate-900 text-slate-200'
                }`}
              >
                <div className="flex justify-between">
                  <span className="font-bold">Step {t.step_number} [{t.role_prompt}] → {t.tool_name ?? 'guard'}</span>
                  <span>{t.guardrail_layer?.toUpperCase()} : {t.guardrail_status}</span>
                </div>
                <div className="text-[11px] mt-1">{t.reasoning_summary}</div>
                {t.guardrail_reason && <div className="text-[11px] text-rose-300 mt-0.5">Reason: {t.guardrail_reason}</div>}
              </div>
            ))}
          </div>

          <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-3 space-y-2 max-h-80 overflow-y-auto">
            <div className="font-semibold text-slate-200 flex items-center gap-1.5">
              <History className="h-4 w-4 text-emerald-400" /> Immutable Decision History (BST +06:00)
            </div>
            {(detail.history ?? []).map((h: any) => (
              <div key={h.seq} className="rounded border border-slate-800 bg-slate-900 p-2 font-mono">
                <div className="flex justify-between text-[11px] text-slate-400">
                  <span className="text-cyan-300 font-bold">{h.event_type}</span>
                  <span>{formatBst(h.occurred_at)}</span>
                </div>
                <div className="text-slate-200 mt-0.5">{h.note}</div>
                <div className="text-[11px] text-slate-500">actor: {h.actor} ({h.actor_role})</div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
