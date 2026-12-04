'use client';
import React, { useCallback, useEffect, useState } from 'react';
import { apiFetch } from '@/lib/api';
import { SloLabPanel } from '@/components/SloLabPanel';
import { IncidentWorkspace } from '@/components/IncidentWorkspace';
import { MetaAndCalibrationPanel } from '@/components/MetaAndCalibrationPanel';
import { Play, Power, RefreshCw, Shield } from 'lucide-react';

const ALL_SCENARIOS = [
  'A', 'B', 'C', 'D', 'E', 'F', 'G', 'H',
  'I', 'J', 'K', 'L', 'M', 'N', 'O', 'P', 'Q', 'R',
  'variants/http2',
  'variants/stats-missing',
  'variants/ambient-waypoint',
  'variants/gitops-revert-conflict',
  'variants/gitops-sync-window',
  'variants/gitops-flux-slow',
  'variants/authorship-ambiguity',
];

export default function HomePage() {
  const [incidents, setIncidents] = useState<any[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<any | null>(null);
  const [sloConfig, setSloConfig] = useState<any | null>(null);
  const [adapters, setAdapters] = useState<any>({ telemetry: 'fixture', reasoning: 'rules', remediation: 'simulated' });
  const [agentCtrl, setAgentCtrl] = useState<any>({ kill_switch: false, default_autonomy: 'L1' });
  const [meta, setMeta] = useState<any | null>(null);
  const [calibration, setCalibration] = useState<any | null>(null);
  const [replayCode, setReplayCode] = useState('A');
  const [role, setRole] = useState('SRE On-Call');
  const [banner, setBanner] = useState<{ msg: string; isError: boolean } | null>(null);
  const [loading, setLoading] = useState(false);

  const showBanner = useCallback((msg: string, isError = false) => {
    setBanner({ msg, isError });
  }, []);

  const refreshAll = useCallback(async () => {
    try {
      const [incRes, sloRes, adRes, ctrlRes, metaRes, calRes] = await Promise.all([
        apiFetch('/api/incidents'),
        apiFetch('/api/slo'),
        apiFetch('/api/adapters'),
        apiFetch('/api/agent/control'),
        apiFetch('/api/meta/observability'),
        apiFetch('/api/calibration'),
      ]);
      const list = incRes.incidents ?? [];
      setIncidents(list);
      setSloConfig(sloRes.active);
      setAdapters(adRes.adapters);
      setAgentCtrl(ctrlRes);
      setMeta(metaRes);
      setCalibration(calRes);

      const targetId = selectedId && list.some((x: any) => x.id === selectedId) ? selectedId : list[0]?.id ?? null;
      if (targetId) {
        setSelectedId(targetId);
        const det = await apiFetch(`/api/incidents/${targetId}`);
        setDetail(det);
      }
    } catch (e: any) {
      showBanner(`API connection error: ${e.message}`, true);
    }
  }, [selectedId, showBanner]);

  useEffect(() => {
    refreshAll();
  }, [refreshAll]);

  async function selectIncident(id: string) {
    setSelectedId(id);
    const det = await apiFetch(`/api/incidents/${id}`);
    setDetail(det);
  }

  async function handleReplay() {
    setLoading(true);
    try {
      const res = await apiFetch('/api/runs/replay', { method: 'POST', body: JSON.stringify({ code: replayCode }) });
      showBanner(`Replayed scenario ${replayCode} -> ${res.incidentId}`);
      setSelectedId(res.incidentId);
      await refreshAll();
    } catch (e: any) {
      showBanner(e.message, true);
    } finally {
      setLoading(false);
    }
  }

  async function swapAdapter(patch: Record<string, string>) {
    setLoading(true);
    try {
      const res = await apiFetch('/api/adapters', {
        method: 'PUT',
        body: JSON.stringify({ ...patch, reEvaluateIncidentId: selectedId ?? undefined }),
      });
      setAdapters(res.adapters);
      showBanner(`Swapped adapters live: ${JSON.stringify(res.adapters)}`);
      await refreshAll();
    } catch (e: any) {
      showBanner(e.message, true);
    } finally {
      setLoading(false);
    }
  }

  async function toggleKillSwitch() {
    const next = !agentCtrl.kill_switch;
    await apiFetch('/api/agent/control', {
      method: 'PUT',
      body: JSON.stringify({ kill_switch: next, actor: role }),
    });
    showBanner(next ? 'KILL SWITCH ACTIVATED: All active incidents dropped to L0!' : 'Kill switch cleared', next);
    await refreshAll();
  }

  return (
    <div className="min-h-screen bg-[#090d16] text-slate-100 p-4 lg:p-6 space-y-4 max-w-[1600px] mx-auto">
      {/* Top Control Header */}
      <header className="rounded-xl border border-slate-800 bg-slate-900/90 p-4 flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <div className="h-9 w-9 rounded-lg bg-emerald-500/20 border border-emerald-500/40 flex items-center justify-center">
            <Shield className="h-5 w-5 text-emerald-400" />
          </div>
          <div>
            <h1 className="text-lg font-bold tracking-tight text-white">
              CHA-BAGAN OPS AI <span className="text-xs font-mono text-emerald-400 ml-2">Kolapata Pay · R1–R17</span>
            </h1>
            <p className="text-xs text-slate-400">
              Bounded Agentic Incident Commander · Hexagonal Core + PostgreSQL Outbox &amp; Idempotency
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs">
          {/* Scenario Replay */}
          <select
            value={replayCode}
            onChange={(e) => setReplayCode(e.target.value)}
            className="rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 font-mono"
          >
            {ALL_SCENARIOS.map((c) => (
              <option key={c} value={c}>
                Scenario {c}
              </option>
            ))}
          </select>
          <button
            disabled={loading}
            onClick={handleReplay}
            className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 hover:bg-emerald-500 px-3 py-1.5 font-medium text-white"
          >
            <Play className="h-3.5 w-3.5" /> Replay
          </button>

          {/* Live Adapter Swap (Section 19) */}
          <div className="flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-950 px-2 py-1">
            <span className="text-slate-400">AI:</span>
            <select
              value={adapters.reasoning}
              onChange={(e) => swapAdapter({ reasoning: e.target.value })}
              className="bg-transparent font-mono text-cyan-300 outline-none"
            >
              <option value="rules">rules</option>
              <option value="llm">llm</option>
              <option value="fault">fault (R)</option>
            </select>
            <span className="text-slate-600">|</span>
            <span className="text-slate-400">Rem:</span>
            <select
              value={adapters.remediation}
              onChange={(e) => swapAdapter({ remediation: e.target.value })}
              className="bg-transparent font-mono text-violet-300 outline-none"
            >
              <option value="simulated">simulated</option>
              <option value="git_pr">git_pr (Saga)</option>
            </select>
          </div>

          {/* Role Switcher */}
          <select
            value={role}
            onChange={(e) => setRole(e.target.value)}
            className="rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5"
          >
            <option>SRE On-Call</option>
            <option>Platform Engineer</option>
            <option>Service Owner</option>
            <option>Engineering Manager</option>
          </select>

          {/* Kill Switch */}
          <button
            onClick={toggleKillSwitch}
            className={`inline-flex items-center gap-1 rounded-lg px-3 py-1.5 font-bold border ${
              agentCtrl.kill_switch
                ? 'border-rose-400 bg-rose-600 text-white animate-pulse'
                : 'border-rose-500/40 bg-rose-500/10 text-rose-300 hover:bg-rose-500/20'
            }`}
          >
            <Power className="h-3.5 w-3.5" /> {agentCtrl.kill_switch ? 'KILL SWITCH ON (L0)' : 'Kill Switch'}
          </button>

          <button
            onClick={refreshAll}
            className="rounded-lg border border-slate-700 bg-slate-800 p-1.5 hover:bg-slate-700"
            title="Refresh state"
          >
            <RefreshCw className="h-4 w-4" />
          </button>
        </div>
      </header>

      {banner && (
        <div
          className={`rounded-lg border px-4 py-2 text-xs font-mono flex justify-between items-center ${
            banner.isError ? 'border-rose-500/50 bg-rose-500/15 text-rose-200' : 'border-emerald-500/50 bg-emerald-500/15 text-emerald-200'
          }`}
        >
          <span>{banner.msg}</span>
          <button onClick={() => setBanner(null)} className="opacity-70 hover:opacity-100">
            ✕
          </button>
        </div>
      )}

      {/* SLO Evaluation Lab */}
      <SloLabPanel sloConfig={sloConfig} incident={detail?.incident} onRefresh={refreshAll} onBanner={showBanner} />

      {/* Main Incident Grid */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-4">
        {/* Left Rail: Incidents */}
        <div className="xl:col-span-3 rounded-xl border border-slate-800 bg-slate-900/70 p-3 space-y-2 max-h-[700px] overflow-y-auto">
          <div className="flex justify-between items-center px-1">
            <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
              Incidents ({incidents.length})
            </h2>
          </div>
          {incidents.map((inc) => (
            <button
              key={inc.id}
              onClick={() => selectIncident(inc.id)}
              className={`w-full text-left rounded-lg border p-2.5 transition space-y-1 ${
                selectedId === inc.id
                  ? 'border-cyan-500 bg-cyan-500/10'
                  : 'border-slate-800 bg-slate-950/60 hover:border-slate-700'
              }`}
            >
              <div className="flex items-center justify-between text-xs font-mono">
                <span className="font-bold text-slate-100">{inc.id}</span>
                <span
                  className={`px-1.5 py-0.5 rounded text-[10px] font-bold ${
                    inc.severity === 'SEV-1'
                      ? 'bg-rose-500/20 text-rose-300'
                      : inc.severity === 'SEV-2'
                        ? 'bg-amber-500/20 text-amber-300'
                        : 'bg-slate-800 text-slate-300'
                  }`}
                >
                  {inc.severity}
                </span>
              </div>
              <div className="text-xs text-slate-300 truncate">{inc.summary}</div>
              <div className="flex justify-between text-[11px] font-mono text-slate-400">
                <span>{inc.status}</span>
                <span>burn {inc.burn_rate_short}x</span>
              </div>
            </button>
          ))}
        </div>

        {/* Right Detail Workspace */}
        <div className="xl:col-span-9">
          <IncidentWorkspace detail={detail} role={role} onRefresh={refreshAll} onBanner={showBanner} />
        </div>
      </div>

      {/* Meta-Observability & Calibration */}
      <MetaAndCalibrationPanel meta={meta} calibration={calibration} />
    </div>
  );
}
