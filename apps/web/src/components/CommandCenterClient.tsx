'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import dynamic from 'next/dynamic';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, API_INSTANCE_URLS, ApiClientError, getActiveApiBase, getLastServedBy } from '@/lib/api';
import { useAppUi } from '@/components/Providers';
import { IncidentDetailView } from '@/components/IncidentDetailView';
import { SloLabPanel } from '@/components/SloLabPanel';
import { MetaAndCalibrationPanel } from '@/components/MetaAndCalibrationPanel';

const AmbientThreeBg = dynamic(
  () => import('@/components/AmbientThreeBg').then((m) => m.AmbientThreeBg),
  { ssr: false }
);
import { AutonomyLevel, IncidentStatus } from '@cha-bagan/contracts';
import {
  Activity,
  AlertTriangle,
  Bot,
  Flame,
  Globe,
  Grid,
  HelpCircle,
  Moon,
  Power,
  RefreshCw,
  Shield,
  Sun,
  X,
  Zap,
} from 'lucide-react';

const SCENARIO_CARDS = [
  { code: 'A', title: 'Pool Limit Cut' },
  { code: 'B', title: 'Canary Failure' },
  { code: 'C', title: 'Mesh Rate Limit' },
  { code: 'D', title: 'Retry Storm' },
  { code: 'E', title: 'Pod Crash' },
  { code: 'F', title: 'Human Hold' },
  { code: 'G', title: 'Argo Conflict' },
  { code: 'H', title: 'Broken Revert' },
  { code: 'I', title: 'Missing Logs' },
  { code: 'J', title: 'Delayed Pool' },
  { code: 'K', title: 'Outlier Eject' },
  { code: 'L', title: 'DB Saturation' },
  { code: 'M', title: 'Metastable Storm' },
  { code: 'N', title: 'Latency Breach' },
  { code: 'O', title: 'Scrape Gap' },
  { code: 'P', title: 'Blind Spot' },
  { code: 'Q', title: 'Prompt Inject' },
  { code: 'R', title: 'Faulty LLM' },
  { code: 'variants/http2', title: 'HTTP/2 Limit' },
  { code: 'variants/stats-missing', title: 'Stats Missing' },
  { code: 'variants/ambient-waypoint', title: 'Ambient Mesh' },
  { code: 'variants/gitops-revert-conflict', title: 'Revert Conflict' },
  { code: 'variants/gitops-sync-window', title: 'Deny Window' },
  { code: 'variants/gitops-flux-slow', title: 'Flux Slow Sync' },
  { code: 'variants/authorship-ambiguity', title: 'Authorship Trap' },
] as const;

function friendlyIncidentTitle(inc: { id: string; scenario_code?: string | undefined; summary: string }): string {
  const code = inc.scenario_code ?? inc.id.replace('INC-', '');
  const card = SCENARIO_CARDS.find((c) => c.code === code);
  if (card) return `${code.replace('variants/', '')} · ${card.title}`;
  return inc.summary.replace(/^\[[^\]]+\]\s*/, '').slice(0, 32);
}

type MainTab = 'flow' | 'slo' | 'health';

export function CommandCenterClient() {
  const { t, theme, toggleTheme, locale, toggleLocale } = useAppUi();
  const queryClient = useQueryClient();

  const [mainTab, setMainTab] = useState<MainTab>('flow');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [role, setRole] = useState<string>('SRE On-Call');
  const [showLauncher, setShowLauncher] = useState(false);
  const [showGuide, setShowGuide] = useState(false);
  const [replayingCode, setReplayingCode] = useState<string | null>(null);
  const [banner, setBanner] = useState<{ msg: string; isError: boolean } | null>(null);
  const [tabVisible, setTabVisible] = useState(true);
  const [servedBy, setServedBy] = useState<string | null>(null);

  useEffect(() => {
    const onVis = () => setTabVisible(!document.hidden);
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, []);

  const showBanner = useCallback((msg: string, isError = false) => {
    setBanner({ msg, isError });
  }, []);

  const pollInterval = tabVisible ? 2500 : false;

  const incidentsQuery = useQuery({
    queryKey: ['incidents'],
    queryFn: async () => {
      const res = await api.getIncidents();
      setServedBy(getLastServedBy() ?? res.instanceId);
      return res;
    },
    refetchInterval: pollInterval,
  });

  const sloQuery = useQuery({ queryKey: ['slo'], queryFn: () => api.getSlo() });
  const servicesQuery = useQuery({ queryKey: ['services'], queryFn: () => api.getServices() });
  const adaptersQuery = useQuery({ queryKey: ['adapters'], queryFn: () => api.getAdapters() });
  const agentCtrlQuery = useQuery({ queryKey: ['agentControl'], queryFn: () => api.getAgentControl() });
  const metaQuery = useQuery({
    queryKey: ['meta'],
    queryFn: () => api.getMetaObservability(),
    refetchInterval: tabVisible ? 3000 : false,
  });
  const calibrationQuery = useQuery({ queryKey: ['calibration'], queryFn: () => api.getCalibration() });

  const instanceHealthQuery = useQuery({
    queryKey: ['instanceHealth'],
    queryFn: async () =>
      Promise.all(
        API_INSTANCE_URLS.map(async (inst) => {
          const probe = await api.probeInstanceReady(inst.url);
          return { id: inst.id, up: probe.up };
        })
      ),
    refetchInterval: tabVisible ? 3000 : false,
  });

  const sortedIncidents = useMemo(() => {
    const list = incidentsQuery.data?.incidents ?? [];
    return [...list].sort((a, b) => Number(b.burn_rate_short ?? 0) - Number(a.burn_rate_short ?? 0));
  }, [incidentsQuery.data?.incidents]);

  const activeId = useMemo(() => {
    if (selectedId && sortedIncidents.some((i) => i.id === selectedId)) return selectedId;
    return sortedIncidents[0]?.id ?? null;
  }, [selectedId, sortedIncidents]);

  const detailQuery = useQuery({
    queryKey: ['incidentDetail', activeId],
    queryFn: async () => {
      if (!activeId) return undefined;
      const d = await api.getIncidentDetail(activeId);
      setServedBy(getLastServedBy() ?? d.instanceId);
      return d;
    },
    enabled: Boolean(activeId),
    refetchInterval: pollInterval,
  });

  useEffect(() => {
    if (!activeId || !incidentsQuery.isSuccess) return;
    const base = getActiveApiBase();
    const es = new EventSource(`${base}/api/incidents/${encodeURIComponent(activeId)}/stream`);
    es.addEventListener('incident_update', () => {
      void queryClient.invalidateQueries({ queryKey: ['incidentDetail', activeId] });
      void queryClient.invalidateQueries({ queryKey: ['incidents'] });
    });
    return () => es.close();
  }, [activeId, incidentsQuery.isSuccess, queryClient]);

  const refreshAll = useCallback(async () => {
    await queryClient.invalidateQueries();
  }, [queryClient]);

  async function handleReplay(code: string) {
    setReplayingCode(code);
    setShowLauncher(false);
    setMainTab('flow');
    try {
      const res = await api.replayScenario({ code });
      setSelectedId(res.incidentId);
      showBanner(`Replayed ${code}`);
      await refreshAll();
    } catch (err) {
      showBanner(err instanceof ApiClientError ? err.message : 'Replay failed', true);
    } finally {
      setReplayingCode(null);
    }
  }

  async function swapAdapter(patch: { reasoning?: 'rules' | 'llm' | 'fault'; remediation?: 'simulated' | 'git_pr' }) {
    try {
      const res = await api.swapAdapters({ ...patch, ...(activeId ? { reEvaluateIncidentId: activeId } : {}) });
      showBanner(`Mode: ${res.adapters.reasoning}`);
      await refreshAll();
    } catch (err) {
      showBanner(err instanceof Error ? err.message : 'Swap failed', true);
    }
  }

  async function toggleKillSwitch() {
    try {
      const next = !(agentCtrlQuery.data?.kill_switch ?? false);
      await api.updateAgentControl({ kill_switch: next, actor: role });
      showBanner(next ? 'KILL SWITCH ON (L0)' : 'Kill switch off', next);
      await refreshAll();
    } catch (err) {
      showBanner(err instanceof Error ? err.message : 'Kill switch update failed', true);
    }
  }

  async function setGlobalAutonomy(lvl: AutonomyLevel) {
    try {
      await api.updateAgentControl({ default_autonomy: lvl, actor: role });
      showBanner(`Autonomy: ${lvl}`);
      await refreshAll();
    } catch (err) {
      showBanner(err instanceof Error ? err.message : 'Autonomy update failed', true);
    }
  }

  const adapters = adaptersQuery.data?.adapters ?? { telemetry: 'fixture', reasoning: 'rules', remediation: 'simulated' };
  const modelName = adaptersQuery.data?.modelName ?? 'gemini-3.8-flash';
  const instances = instanceHealthQuery.data ?? [
    { id: 'api-1', up: true },
    { id: 'api-2', up: false },
  ];
  const upCount = instances.filter((i) => i.up).length;
  const readOnlyDegraded = Boolean(incidentsQuery.data?.readOnlyDegraded || metaQuery.data?.readOnlyDegraded);
  const objective = Number(sloQuery.data?.active?.objective ?? 0.999);

  return (
    <div className="relative isolate min-h-screen p-4 lg:p-6 space-y-5 max-w-[1540px] mx-auto">
      <AmbientThreeBg />
      {/* Clean Single-Focus Header */}
      <header className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-1)] p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="h-10 w-10 rounded-xl bg-emerald-500/20 border border-emerald-500/40 flex items-center justify-center">
              <Shield className="h-5 w-5 text-emerald-400" />
            </div>
            <div>
              <div className="flex items-center gap-2.5">
                <h1 className="text-lg font-bold">CHA-BAGAN OPS</h1>
                <span className="text-xs font-mono text-[var(--text-muted)]">
                  {upCount}/{instances.length} API{servedBy ? ` · ${servedBy}` : ''}
                </span>
              </div>
              <div className="flex items-center gap-2 mt-1">
                {(['flow', 'slo', 'health'] as const).map((tabKey) => (
                  <button
                    key={tabKey}
                    type="button"
                    onClick={() => setMainTab(tabKey)}
                    className={`px-3 py-1 rounded-lg text-xs font-semibold transition ${
                      mainTab === tabKey
                        ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40'
                        : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    {tabKey === 'flow' ? 'Incident Flow' : tabKey === 'slo' ? 'SLO Lab' : 'System Health'}
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 text-xs">
            <button
              type="button"
              onClick={() => setShowLauncher((v) => !v)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] px-3 py-2 font-semibold"
            >
              <Grid className="h-4 w-4 text-emerald-400" /> Scenarios
            </button>

            <div className="inline-flex items-center gap-1.5 rounded-lg border border-purple-500/40 bg-purple-500/10 px-3 py-2 font-mono text-purple-300">
              <Bot className="h-4 w-4" />
              <select
                aria-label="AI Mode"
                value={adapters.reasoning}
                onChange={(e) => void swapAdapter({ reasoning: e.target.value as 'rules' | 'llm' | 'fault' })}
                className="bg-transparent outline-none cursor-pointer font-semibold"
                title="Reasoning and evidence explanations only; this setting does not grant infrastructure access."
              >
                <option value="llm">{modelName}</option>
                <option value="rules">Rules</option>
                <option value="fault">Fault Test</option>
              </select>
            </div>

            <select
              aria-label="Operator Role"
              value={role}
              onChange={(e) => setRole(e.target.value)}
              className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] px-3 py-2"
            >
              <option>SRE On-Call</option>
              <option>Platform Engineer</option>
              <option>Service Owner</option>
              <option>Engineering Manager</option>
            </select>

            <select
              aria-label="Autonomy"
              value={agentCtrlQuery.data?.default_autonomy ?? 'L1'}
              onChange={(e) => void setGlobalAutonomy(e.target.value as AutonomyLevel)}
              className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] px-2.5 py-2 font-mono"
              title="L3 is restricted to the configured local simulator; it has no live cluster or Git provider access."
            >
              <option value="L0">L0</option>
              <option value="L1">L1</option>
              <option value="L2">L2</option>
              <option value="L3">L3</option>
            </select>

            <button
              type="button"
              onClick={() => void toggleKillSwitch()}
              className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-2 font-bold border ${
                agentCtrlQuery.data?.kill_switch
                  ? 'border-rose-400 bg-rose-600 text-white'
                  : 'border-rose-500/50 bg-rose-500/15 text-rose-300'
              }`}
            >
              <Power className="h-4 w-4" />
              {agentCtrlQuery.data?.kill_switch ? t.killSwitchOn : t.killSwitch}
            </button>

            <button type="button" onClick={() => setShowGuide(true)} className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] p-2" title="Guide">
              <HelpCircle className="h-4 w-4 text-cyan-400" />
            </button>
            <button type="button" onClick={toggleLocale} className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] px-2.5 py-2 font-mono">
              <Globe className="h-3.5 w-3.5 inline mr-1" />
              {locale.toUpperCase()}
            </button>
            <button type="button" onClick={toggleTheme} className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] p-2" title="Theme">
              {theme === 'dark' ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
            </button>
            <button type="button" onClick={() => void refreshAll()} className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] p-2" title="Refresh">
              <RefreshCw className="h-4 w-4" />
            </button>
          </div>
        </div>
      </header>

      {readOnlyDegraded && (
        <div className="rounded-xl border border-amber-500/50 bg-amber-500/15 px-4 py-2.5 text-sm font-mono text-amber-300 flex items-center gap-2">
          <AlertTriangle className="h-4 w-4 shrink-0" />
          <span>{t.degradedReadOnly}</span>
        </div>
      )}

      {replayingCode && (
        <div className="rounded-xl border border-cyan-500/40 bg-cyan-500/10 px-4 py-2.5 text-sm font-mono text-cyan-300 flex items-center gap-2">
          <Zap className="h-4 w-4 animate-pulse" />
          <span>Replaying {replayingCode}...</span>
        </div>
      )}

      {showLauncher && (
        <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-1)] p-4">
          <div className="grid grid-cols-2 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-7 gap-2.5">
            {SCENARIO_CARDS.map((sc) => (
              <button
                key={sc.code}
                type="button"
                disabled={replayingCode !== null}
                onClick={() => void handleReplay(sc.code)}
                className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] p-3 text-left hover:border-emerald-500/50 transition space-y-1 disabled:opacity-50"
              >
                <div className="flex items-center justify-between font-mono text-xs font-bold text-emerald-400">
                  <span>{sc.code.replace('variants/', 'V/')}</span>
                  <Flame className="h-3.5 w-3.5 opacity-70" />
                </div>
                <div className="text-xs font-medium truncate">{sc.title}</div>
              </button>
            ))}
          </div>
        </section>
      )}

      {banner && (
        <div
          className={`rounded-xl border px-4 py-2.5 text-xs font-mono flex justify-between items-center ${
            banner.isError ? 'border-rose-500/50 bg-rose-500/15 text-rose-300' : 'border-emerald-500/50 bg-emerald-500/15 text-emerald-300'
          }`}
        >
          <span>{banner.msg}</span>
          <button type="button" onClick={() => setBanner(null)} className="opacity-70 hover:opacity-100">
            ✕
          </button>
        </div>
      )}

      {/* TAB 1: Incident Flow (Clean & Focused) */}
      {mainTab === 'flow' && (
        <div className="grid grid-cols-1 xl:grid-cols-12 gap-5 items-start">
          <aside className="xl:col-span-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-1)] p-3.5 space-y-2.5 max-h-[860px] overflow-y-auto">
            <div className="flex justify-between items-center px-1">
              <h2 className="text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                {t.incidents} ({sortedIncidents.length})
              </h2>
              <Activity className="h-4 w-4 text-emerald-400" />
            </div>

            {incidentsQuery.isLoading ? (
              <div className="space-y-2.5">
                {[1, 2, 3, 4].map((n) => (
                  <div key={n} className="h-20 animate-pulse rounded-lg bg-[var(--bg-surface-2)]" />
                ))}
              </div>
            ) : incidentsQuery.isError ? (
              <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 p-3 text-xs space-y-2 text-rose-300">
                <div className="font-semibold">API unreachable</div>
                <button
                  type="button"
                  onClick={() => void incidentsQuery.refetch()}
                  className="rounded border border-rose-500/40 px-2.5 py-1 font-mono"
                >
                  Retry
                </button>
              </div>
            ) : (
              sortedIncidents.map((inc) => {
                const burn = Number(inc.burn_rate_short ?? 0);
                const burnBar = Math.min(100, Math.round((burn / 20) * 100));
                return (
                  <button
                    key={inc.id}
                    type="button"
                    onClick={() => setSelectedId(inc.id)}
                    className={`w-full text-left rounded-lg border p-3 transition space-y-2 ${
                      activeId === inc.id
                        ? 'border-cyan-500 bg-cyan-500/10'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-surface-2)] hover:border-slate-500'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-sm font-semibold truncate">{friendlyIncidentTitle(inc)}</span>
                      <span
                        className={`px-2 py-0.5 rounded text-xs font-mono font-bold shrink-0 ${
                          inc.severity === 'SEV-1'
                            ? 'bg-rose-500/20 text-rose-300'
                            : inc.severity === 'SEV-2'
                              ? 'bg-amber-500/20 text-amber-300'
                              : 'bg-slate-700/60 text-slate-300'
                        }`}
                      >
                        {inc.severity}
                      </span>
                    </div>
                    <div className="flex justify-between text-xs font-mono text-[var(--text-muted)]">
                      <span>{inc.status}</span>
                      <span>{burn}x burn</span>
                    </div>
                    <div className="h-1.5 w-full rounded bg-[var(--bg-surface-0)] overflow-hidden">
                      <div
                        className={`h-full ${burn >= 14.4 ? 'bg-rose-500' : burn >= 1 ? 'bg-amber-500' : 'bg-emerald-500'}`}
                        style={{ width: `${Math.max(4, burnBar)}%` }}
                      />
                    </div>
                  </button>
                );
              })
            )}
          </aside>

          <main className="xl:col-span-9">
            {detailQuery.isLoading && !detailQuery.data ? (
              <div className="space-y-4">
                <div className="h-32 animate-pulse rounded-xl bg-[var(--bg-surface-1)]" />
                <div className="h-[340px] animate-pulse rounded-xl bg-[var(--bg-surface-1)]" />
              </div>
            ) : (
              <IncidentDetailView
                detail={detailQuery.data}
                servicesData={servicesQuery.data}
                objective={objective}
                role={role}
                readOnlyDegraded={readOnlyDegraded}
                onRefresh={refreshAll}
                onBanner={showBanner}
                onOptimisticStatus={(nextStatus: IncidentStatus) => {
                  if (!activeId) return;
                  queryClient.setQueryData(['incidentDetail', activeId], (old: typeof detailQuery.data) =>
                    old ? { ...old, incident: { ...old.incident, status: nextStatus } } : old
                  );
                }}
              />
            )}
          </main>
        </div>
      )}

      {/* TAB 2: SLO Lab */}
      {mainTab === 'slo' && (
        <div className="space-y-4">
          <SloLabPanel
            sloConfig={sloQuery.data?.active}
            incident={detailQuery.data?.incident}
            onRefresh={refreshAll}
            onBanner={showBanner}
          />
          <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-1)] p-4 space-y-2 text-sm">
            <div className="font-semibold">Remediation Mode</div>
            <div className="flex gap-2 text-xs font-mono">
              {(['simulated', 'git_pr'] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  onClick={() => void swapAdapter({ remediation: mode })}
                  className={`px-3 py-1.5 rounded-lg border ${
                    adapters.remediation === mode
                      ? 'border-cyan-500 bg-cyan-500/20 text-cyan-300 font-bold'
                      : 'border-[var(--border-subtle)] bg-[var(--bg-surface-2)]'
                  }`}
                >
                  {mode === 'git_pr' ? 'Local GitOps PR' : 'Cluster simulation'}
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* TAB 3: System Health */}
      {mainTab === 'health' && (
        <MetaAndCalibrationPanel meta={metaQuery.data} calibration={calibrationQuery.data} />
      )}

      {/* Simple Guide Drawer */}
      {showGuide && (
        <div className="fixed inset-0 z-50 flex justify-end bg-black/50" onClick={() => setShowGuide(false)}>
          <aside
            className="w-full max-w-md h-full bg-[var(--bg-surface-1)] border-l border-[var(--border-subtle)] p-6 overflow-y-auto space-y-4 text-sm"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <h3 className="text-base font-bold">Quick Demo Guide</h3>
              <button type="button" onClick={() => setShowGuide(false)} className="rounded p-1.5 hover:bg-[var(--bg-surface-2)]">
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="space-y-3 text-xs">
              <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] p-3.5 space-y-1">
                <div className="font-semibold text-emerald-400">1. Pick Scenario (Left Rail)</div>
                <p className="text-[var(--text-muted)]">Replay a fixture to create an incident.</p>
              </div>
              <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] p-3.5 space-y-1">
                <div className="font-semibold text-cyan-400">2. Follow the 8-Stage Pipeline</div>
                <p className="text-[var(--text-muted)]">Follow the incident through its 8 pipeline stages.</p>
              </div>
              <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] p-3.5 space-y-1">
                <div className="font-semibold text-purple-400">3. Bounded AI (Not a Chatbot)</div>
                <p className="text-[var(--text-muted)]">AI explains available evidence; it does not have infrastructure access.</p>
              </div>
              <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] p-3.5 space-y-1">
                <div className="font-semibold text-amber-400">4. One Green Button</div>
                <p className="text-[var(--text-muted)]">L3 runs only against the local simulator. Human approval and closure remain explicit.</p>
              </div>
            </div>
          </aside>
        </div>
      )}
    </div>
  );
}
