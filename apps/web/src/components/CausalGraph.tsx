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
        background: 'rgba(168, 85, 247, 0.10)',
        badge: 'UNKNOWN',
        badgeClass: 'bg-purple-500/20 text-purple-300',
      };
  }
}

export function CausalGraph({
  incident,
  attribution,
  services,
  dependencies,
  onSelectEvidence,
  onExplainNode,
}: CausalGraphProps) {
  const { layoutNodes, layoutEdges } = useMemo(() => {
    const g = new dagre.graphlib.Graph();
    g.setDefaultEdgeLabel(() => ({}));
    g.setGraph({ rankdir: 'LR', nodesep: 50, ranksep: 90 });

    const edgeSet = new Set(
      services.filter((s) => s.onEdgePath ?? s.on_edge_path ?? false).map((s) => s.id)
    );
    if (edgeSet.size === 0) {
      ['gateway-edge', 'payments-api', 'ledger-service', 'kyc-service', 'fx-rates-service'].forEach((id) =>
        edgeSet.add(id)
      );
    }

    const serviceIds =
      services.length > 0
        ? services.map((s) => s.id)
        : [
            'gateway-edge',
            'payments-api',
            'ledger-service',
            'kyc-service',
            'fx-rates-service',
            'settlement-service',
            'notification-service',
            'fx-rates-cache',
          ];

    const attrTarget = attribution?.object_name ?? '';
    const declined = Boolean(attribution?.declined_insufficient);

    const rawNodes: Array<{ id: string; label: string; role: NodeRole; diffChip?: string; isConfig?: boolean }> =
      serviceIds.map((id) => {
        const onEdge = edgeSet.has(id);
        let role: NodeRole = onEdge ? 'exonerated' : 'off_path';
        if (id === incident.service_id) {
          role = declined ? 'unknown' : 'victim';
        } else if (!declined && attrTarget && id.includes(attrTarget.replace('-canary', ''))) {
          role = 'root_cause';
        }
        return { id, label: id, role };
      });

    const cfgNodeId =
      !declined && attribution?.object_kind && attribution?.object_name
        ? `cfg:${attribution.object_kind}/${attribution.object_name}`
        : null;

    if (cfgNodeId && attribution) {
      rawNodes.push({
        id: cfgNodeId,
        label: `${attribution.object_kind}/${attribution.object_name}`,
        role: 'root_cause',
        isConfig: true,
        ...(attribution.previous_value && attribution.current_value
          ? { diffChip: `${attribution.previous_value} → ${attribution.current_value}` }
          : {}),
      });
    }

    for (const n of rawNodes) {
      g.setNode(n.id, { width: 220, height: n.diffChip ? 86 : 68 });
    }

    const depEdges =
      dependencies.length > 0
        ? dependencies
        : [
            { caller_service: 'gateway-edge', callee_service: 'payments-api', is_critical_path: true },
            { caller_service: 'payments-api', callee_service: 'ledger-service', is_critical_path: true },
            { caller_service: 'payments-api', callee_service: 'kyc-service', is_critical_path: true },
            { caller_service: 'payments-api', callee_service: 'fx-rates-service', is_critical_path: true },
            { caller_service: 'payments-api', callee_service: 'notification-service', is_critical_path: false },
            { caller_service: 'settlement-service', callee_service: 'fx-rates-cache', is_critical_path: false },
            { caller_service: 'settlement-service', callee_service: 'ledger-service', is_critical_path: false },
          ];

    const builtEdges: Edge[] = depEdges.map((d, idx) => {
      g.setEdge(d.caller_service, d.callee_service);
      const isOff = !edgeSet.has(d.caller_service) || !edgeSet.has(d.callee_service);
      return {
        id: `e-${d.caller_service}-${d.callee_service}-${idx}`,
        source: d.caller_service,
        target: d.callee_service,
        animated: !isOff && d.caller_service === 'gateway-edge',
        style: {
          stroke: isOff ? '#475569' : '#38bdf8',
          strokeDasharray: isOff ? '5 4' : undefined,
          strokeWidth: isOff ? 1.5 : 2.2,
        },
        markerEnd: { type: MarkerType.ArrowClosed, color: isOff ? '#475569' : '#38bdf8' },
      };
    });

    if (cfgNodeId && attribution) {
      const targetSvc =
        rawNodes.find((n) => !n.isConfig && attribution.object_name?.includes(n.id))?.id ?? 'ledger-service';
      if (rawNodes.some((n) => n.id === targetSvc)) {
        g.setEdge(targetSvc, cfgNodeId);
        builtEdges.push({
          id: `e-${targetSvc}-cfg`,
          source: targetSvc,
          target: cfgNodeId,
          animated: true,
          style: { stroke: '#ef4444', strokeWidth: 2.2 },
          markerEnd: { type: MarkerType.ArrowClosed, color: '#ef4444' },
        });
      }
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
        position: { x: (pos?.x ?? 0) - 110, y: (pos?.y ?? 0) - 36 },
        sourcePosition: Position.Right,
        targetPosition: Position.Left,
        style: {
          width: 220,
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
                >
                  <Sparkles className="h-3 w-3" /> ai
                </button>
              </div>
              <div className="text-xs font-mono font-semibold truncate">{n.label}</div>
              {n.diffChip && (
                <div className="text-xs font-mono text-rose-300 bg-rose-500/15 px-2 py-0.5 rounded truncate">
                  {n.diffChip}
                </div>
              )}
            </div>
          ),
        },
      };
    });

    return { layoutNodes: nodes, layoutEdges: builtEdges };
  }, [incident.service_id, attribution, services, dependencies, onExplainNode]);

  const evidenceLinks = attribution?.evidence_links ?? [];

  return (
    <div className="space-y-3">
      <div className="h-[340px] w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-0)] overflow-hidden">
        <ReactFlow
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
