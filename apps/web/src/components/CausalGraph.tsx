'use client';

import React, { useMemo } from 'react';
import {
  Background,
  Controls,
  Edge,
  MarkerType,
  Node,
  Position,
  ReactFlow,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import dagre from '@dagrejs/dagre';
import { AttributionDto, EvidenceLinkDto, IncidentDto } from '@cha-bagan/contracts';
import { AlertTriangle, CheckCircle2, HelpCircle, Server, ShieldAlert, Sparkles } from 'lucide-react';

interface CausalGraphProps {
  incident: IncidentDto;
  attribution: AttributionDto | undefined;
  services: Array<{
    id: string;
    displayName?: string | undefined;
    display_name?: string | undefined;
    onEdgePath?: boolean | undefined;
    on_edge_path?: boolean | undefined;
  }>;
  dependencies: Array<{
    caller_service: string;
    callee_service: string;
    is_critical_path: boolean;
  }>;
  evidenceBundle?: {
    changes: Array<Record<string, unknown>>;
    logs: Array<Record<string, unknown>>;
    spans: Array<Record<string, unknown>>;
    metrics: Array<Record<string, unknown>>;
  };
  onSelectEvidence: (ev: EvidenceLinkDto) => void;
  onExplainNode: (nodeId: string) => void;
}

type NodeRole = 'victim' | 'root_cause' | 'exonerated' | 'off_path' | 'unknown';

function roleStyles(role: NodeRole) {
  switch (role) {
    case 'root_cause':
      return {
        border: '2px solid #ef4444',
        background: 'rgba(239, 68, 68, 0.14)',
        badge: 'BROKEN',
        badgeClass: 'bg-rose-500/20 text-rose-300',
      };
    case 'victim':
      return {
        border: '2px solid #f59e0b',
        background: 'rgba(245, 158, 11, 0.14)',
        badge: 'VICTIM',
        badgeClass: 'bg-amber-500/20 text-amber-300',
      };
    case 'exonerated':
      return {
        border: '1.5px solid #10b981',
        background: 'rgba(16, 185, 129, 0.10)',
        badge: 'OK',
        badgeClass: 'bg-emerald-500/20 text-emerald-300',
      };
    case 'off_path':
      return {
        border: '1.5px dashed #64748b',
        background: 'rgba(100, 116, 139, 0.08)',
        badge: 'OFF-PATH',
        badgeClass: 'bg-slate-700/60 text-slate-400',
      };
    default:
      return {
        border: '1.5px dashed #a855f7',
        background: 'rgba(168, 85, 247, 0.12)',
        badge: 'UNKNOWN',
        badgeClass: 'bg-purple-500/20 text-purple-300',
      };
  }
}

function compactLabel(value: string, maxLength = 26): string {
  const text = value.replace(/\s+/g, ' ').trim();
  return text.length > maxLength ? `${text.slice(0, maxLength - 3)}...` : text;
}

export function CausalGraph({
  incident,
  attribution,
  services,
  dependencies,
  evidenceBundle,
  onSelectEvidence,
  onExplainNode,
}: CausalGraphProps) {
  const { layoutNodes, layoutEdges } = useMemo(() => {
    const g = new dagre.graphlib.Graph();
    g.setDefaultEdgeLabel(() => ({}));
    g.setGraph({ rankdir: 'LR', nodesep: 48, ranksep: 88 });

    const edgeServices = new Set(
      services.filter((service) => service.onEdgePath ?? service.on_edge_path ?? false).map((service) => service.id)
    );
    const serviceIds = new Set([
      incident.service_id,
      ...services.map((service) => service.id),
      ...dependencies.flatMap((dependency) => [dependency.caller_service, dependency.callee_service]),
    ]);
    const attrKind = attribution?.object_kind?.trim() ?? '';
    const attrName = attribution?.object_name?.trim() ?? '';
    const hasEvidence = Object.values(evidenceBundle ?? {}).some((entries) => entries.length > 0);
    const declined = Boolean(attribution?.declined_insufficient);
    const burn = Number(incident.burn_rate_short ?? 0);
    const errorRate = Number(incident.user_visible_err_rate ?? 0);
    const mechanism = attribution?.failure_mechanism?.trim();
    const shortMechanism = mechanism ? compactLabel(mechanism) : undefined;

    const rawNodes: Array<{ id: string; label: string; role: NodeRole; chip?: string }> = [...serviceIds].map((id) => {
      const isIncidentService = id === incident.service_id;
      const matchesAttribution = Boolean(attrName && id.toLowerCase() === attrName.toLowerCase());
      const role: NodeRole = declined
        ? isIncidentService
          ? 'unknown'
          : edgeServices.has(id)
            ? 'exonerated'
            : 'off_path'
        : matchesAttribution
          ? 'root_cause'
          : isIncidentService && (errorRate > 0 || burn > 0)
            ? 'victim'
            : edgeServices.has(id)
              ? 'exonerated'
              : 'off_path';
      const chip = isIncidentService
        ? declined
          ? 'Insufficient evidence'
          : `${(errorRate * 100).toFixed(2)}% user errors · ${burn}x burn`
        : undefined;
      return { id, label: id, role, ...(chip ? { chip } : {}) };
    });

    const causeNodeId = !declined && attrKind && attrName ? `cause:${attrKind}:${attrName}` : undefined;
    const unknownNodeId = declined || !hasEvidence ? `unknown:${incident.id}` : undefined;
    const causeParentService = causeNodeId
      ? [...serviceIds].find((id) => attrName.toLowerCase().includes(id.toLowerCase())) ?? incident.service_id
      : undefined;
    const extraNodes: Array<{ id: string; label: string; parent: string; role: NodeRole; chip?: string; edgeLabel: string }> = [];
    if (causeNodeId) {
      extraNodes.push({
        id: causeNodeId,
        label: `${attrKind}/${attrName}`,
        parent: causeParentService ?? incident.service_id,
        role: 'root_cause',
        ...(attribution?.previous_value && attribution.current_value
          ? { chip: `${attribution.previous_value} → ${attribution.current_value}` }
          : {}),
        edgeLabel: shortMechanism || 'attributed cause',
      });
    } else if (unknownNodeId) {
      const evidenceCount = Object.values(evidenceBundle ?? {}).reduce((count, entries) => count + entries.length, 0);
      extraNodes.push({
        id: unknownNodeId,
        label: declined ? 'Attribution unresolved' : 'Evidence unavailable',
        parent: incident.service_id,
        role: 'unknown',
        chip: `${evidenceCount} evidence records`,
        edgeLabel: 'unknown',
      });
    }

    for (const extra of extraNodes) {
      rawNodes.push({ id: extra.id, label: extra.label, role: extra.role, ...(extra.chip ? { chip: extra.chip } : {}) });
    }

    for (const n of rawNodes) {
      g.setNode(n.id, { width: 190, height: n.chip ? 84 : 66 });
    }

    const builtEdges: Edge[] = dependencies.map((d, idx) => {
      g.setEdge(d.caller_service, d.callee_service);
      const isOff = !edgeServices.has(d.caller_service) || !edgeServices.has(d.callee_service);
      const isAffectedLink =
        !declined &&
        d.is_critical_path &&
        (causeParentService
          ? (d.caller_service === incident.service_id && d.callee_service === causeParentService) ||
            (d.callee_service === incident.service_id && d.caller_service === causeParentService)
          : d.caller_service === incident.service_id || d.callee_service === incident.service_id);

      return {
        id: `e-${d.caller_service}-${d.callee_service}-${idx}`,
        source: d.caller_service,
        target: d.callee_service,
        animated: isAffectedLink,
        ...(isAffectedLink
          ? {
              label: shortMechanism || (burn > 0 ? `${burn}x burn` : `${(errorRate * 100).toFixed(2)}% errors`),
              labelStyle: { fill: '#fca5a5', fontSize: 11, fontWeight: 600 },
            }
          : {}),
        style: {
          stroke: isAffectedLink ? '#f59e0b' : isOff ? '#475569' : '#38bdf8',
          strokeDasharray: isOff ? '5 4' : undefined,
          strokeWidth: isAffectedLink ? 2.6 : isOff ? 1.4 : 2,
        },
        markerEnd: { type: MarkerType.ArrowClosed, color: isAffectedLink ? '#f59e0b' : isOff ? '#475569' : '#38bdf8' },
      };
    });

    for (const extra of extraNodes) {
      g.setEdge(extra.parent, extra.id);
      builtEdges.push({
        id: `e-${extra.parent}-${extra.id}`,
        source: extra.parent,
        target: extra.id,
        animated: extra.role === 'root_cause',
        label: extra.edgeLabel,
        labelStyle: { fill: extra.role === 'root_cause' ? '#fca5a5' : '#94a3b8', fontSize: 11 },
        style: {
          stroke: extra.role === 'root_cause' ? '#ef4444' : '#a855f7',
          strokeDasharray: extra.role === 'unknown' ? '5 4' : undefined,
          strokeWidth: 2.2,
        },
        markerEnd: {
          type: MarkerType.ArrowClosed,
          color: extra.role === 'root_cause' ? '#ef4444' : '#a855f7',
        },
      });
    }

    dagre.layout(g);

    const nodes: Node[] = rawNodes.map((n) => {
      const pos = g.node(n.id);
      const st = roleStyles(n.role);
      const RoleIcon =
        n.role === 'root_cause'
          ? ShieldAlert
          : n.role === 'victim'
            ? AlertTriangle
            : n.role === 'exonerated'
              ? CheckCircle2
              : n.role === 'unknown'
                ? HelpCircle
                : Server;

      return {
        id: n.id,
        position: { x: (pos?.x ?? 0) - 95, y: (pos?.y ?? 0) - 38 },
        sourcePosition: Position.Right,
        targetPosition: Position.Left,
        style: {
          width: 190,
          border: st.border,
          background: st.background,
          borderRadius: 12,
          padding: 10,
          color: 'inherit',
        },
        data: {
          label: (
            <div className="text-left space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-xs font-mono font-bold ${st.badgeClass}`}>
                  <RoleIcon className="h-3.5 w-3.5" />
                  {st.badge}
                </span>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onExplainNode(n.label);
                  }}
                  className="inline-flex items-center gap-1 text-xs font-mono px-2 py-0.5 rounded border border-purple-500/40 bg-purple-500/15 text-purple-300 hover:bg-purple-500/25"
                  title="Explain using this incident's available evidence"
                >
                  <Sparkles className="h-3 w-3" /> explain
                </button>
              </div>
              <div className="text-xs font-mono font-semibold truncate">{n.label}</div>
              {n.chip && (
                <div className="text-xs font-mono px-2 py-0.5 rounded truncate bg-black/20">
                  {n.chip}
                </div>
              )}
            </div>
          ),
        },
      };
    });

    return { layoutNodes: nodes, layoutEdges: builtEdges };
  }, [incident, attribution, services, dependencies, evidenceBundle, onExplainNode]);

  const evidenceLinks = attribution?.evidence_links ?? [];

  return (
    <div className="space-y-3">
      <div className="h-[350px] w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-0)]/80 backdrop-blur-sm overflow-hidden">
        <ReactFlow
          key={incident.id}
          nodes={layoutNodes}
          edges={layoutEdges}
          fitView
          proOptions={{ hideAttribution: true }}
          nodesDraggable={false}
          nodesConnectable={false}
        >
          <Background gap={18} size={1} color="rgba(148,163,184,0.15)" />
          <Controls showInteractive={false} />
        </ReactFlow>
      </div>
      {dependencies.length === 0 && (
        <p className="text-xs text-[var(--text-muted)]">Dependency data is unavailable; only this incident&apos;s service and evidence are shown.</p>
      )}

      {evidenceLinks.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span className="text-[var(--text-muted)] font-medium">Evidence:</span>
          {evidenceLinks.slice(0, 8).map((ev, idx) => (
            <button
              key={`${ev.id}-${idx}`}
              type="button"
              onClick={() => onSelectEvidence(ev)}
              className="inline-flex items-center gap-1 rounded-lg border border-cyan-500/30 bg-cyan-500/10 px-2.5 py-1 font-mono text-cyan-300 hover:bg-cyan-500/20"
            >
              <span>{ev.kind.toUpperCase()}</span>
              <span>{ev.id}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
