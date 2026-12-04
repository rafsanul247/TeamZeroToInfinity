import { attributeRootCause } from './attribute/attributor.js';
import { AgentBudgetConfig, buildBoundedTrajectory } from './agent/boundedAgent.js';
import { correlateTelemetry } from './correlate/correlator.js';
import { buildRemediationProposal, computeSeverityAndBlastRadius } from './decide/safetyChain.js';
import {
  AuditStorePort,
  ChangeEventPort,
  ClockPort,
  IncidentCommandPort,
  LogQueryPort,
  MetricsQueryPort,
  ReasoningPort,
  TraceQueryPort,
} from './ports/index.js';
import { evaluatePartOneRequests, evaluatePartTwoCounters } from './slo/sloEvaluator.js';
import {
  AgentTrajectoryStep,
  AttributionProposal,
  AutonomyLevel,
  CorrelationResult,
  IncidentStatus,
  RemediationProposal,
  SeverityLevel,
  SloEvaluationResult,
} from './types.js';

export interface PipelineRunOutput {
  slo: SloEvaluationResult;
  correlation: CorrelationResult;
  attribution: AttributionProposal;
  severity: SeverityLevel;
  severityReason: string;
  proposal: RemediationProposal | null;
  status: IncidentStatus;
  processingState: 'COMPLETED' | 'AI_UNAVAILABLE' | 'DEGRADED';
  trajectory: AgentTrajectoryStep[];
  aiMetadata: {
    adapterUsed: string;
    fallbackUsed: boolean;
    modelName?: string | undefined;
    tokensUsed?: number | undefined;
    error?: string | undefined;
  };
}

// Pipes & Filters 8-Stage Chain (Collect -> Observe -> Correlate -> Attribute -> Decide -> ...)
export async function runIncidentAnalysisPipeline(params: {
  runId: string;
  scenarioCode: string;
  serviceId: string;
  context: Record<string, unknown>;
  autonomyLevel: AutonomyLevel;
  killSwitch: boolean;
  remediationAdapter: 'simulated' | 'git_pr';
  budget: AgentBudgetConfig;
  ports: {
    metrics: MetricsQueryPort;
    logs: LogQueryPort;
    traces: TraceQueryPort;
    changes: ChangeEventPort;
    reasoning: ReasoningPort;
    audit: AuditStorePort;
    clock: ClockPort;
    cmd: IncidentCommandPort;
  };
}): Promise<PipelineRunOutput> {
  const { runId, scenarioCode, serviceId, context, autonomyLevel, killSwitch, remediationAdapter, budget, ports } = params;

  const [services, sloConfig, requests, counters, metricSamples, logs, spans, changes] = await Promise.all([
    ports.cmd.getServices(),
    ports.cmd.getSloConfig(serviceId),
    ports.metrics.getRequests(runId),
    ports.metrics.getCounters(runId),
    ports.metrics.getMetricSamples(runId),
    ports.logs.getLogs(runId),
    ports.traces.getSpans(runId),
    ports.changes.listChangeEvents(runId),
  ]);

  // Stage 2: Observe (R1 / R8)
  const slo =
    requests.length > 0
      ? evaluatePartOneRequests(requests, sloConfig)
      : evaluatePartTwoCounters(counters, sloConfig);

  // Stage 3: Correlate (R9)
  const correlation = correlateTelemetry({
    serviceId,
    logs,
    spans,
    metricSamples,
    counters,
    changes,
    context,
  });

  // Collect valid evidence IDs present in store (Output guardrail checks against this set)
  const availableEvidenceIds = new Set<string>([
    ...metricSamples.map((m) => m.externalId),
    ...logs.map((l) => l.externalId),
    ...spans.map((s) => s.externalId),
    ...changes.map((c) => c.externalId),
    ...changes.filter((c) => c.commitSha).map((c) => String(c.commitSha)),
    ...counters.filter((c) => c.id).map((c) => String(c.id)),
  ]);

  // Stage 4: Attribute (R2 / R10) using Reasoning Port (LLM / Rules / Fault) + Deterministic Engine
  const reasoningRes = await ports.reasoning.reason({
    runId,
    scenarioCode,
    context,
    sloSummary: {
      userVisibleErrorRate: slo.userVisibleErrorRate,
      burnRate: slo.burnRate,
      latencyP99Ms: slo.latencyP99Ms,
    },
    logs,
    spans,
    changes,
    availableEvidenceIds,
  });

  const deterministicAttr = attributeRootCause({
    serviceId,
    slo,
    correlation,
    logs,
    spans,
    metricSamples,
    counters,
    changes,
    services,
    context,
  });

  // Merge LLM narrative enrichment when available, preserving verified deterministic facts
  const attribution: AttributionProposal = reasoningRes.proposal
    ? {
        ...deterministicAttr,
        narrative: reasoningRes.proposal.narrative || deterministicAttr.narrative,
      }
    : deterministicAttr;

  const trajectoryRes = buildBoundedTrajectory({
    logs,
    changes,
    availableEvidenceIds,
    currentAutonomy: killSwitch ? 'L0' : autonomyLevel,
    budget,
    faultOutputs: reasoningRes.faultRecords,
    modelName: reasoningRes.modelName,
    tokensUsed: reasoningRes.tokensUsed,
    summaryNarrative: attribution.narrative,
  });

  // Stage 5: Decide (R3 + R4)
  const { severity, severityReason } = computeSeverityAndBlastRadius({
    slo,
    attribution,
    services,
    context,
  });

  // Determine Reference Time ("now" for 30m human-recency guard in fixture replay)
  const decisionTimeStr = (context.decision_time as string | undefined) ?? undefined;
  const now = decisionTimeStr ? new Date(decisionTimeStr) : ports.clock.now();

  let status: IncidentStatus = 'ATTRIBUTED';
  let proposal: RemediationProposal | null = null;

  if (trajectoryRes.haltedByBudgetOrKillSwitch) {
    status = 'ESCALATED';
  } else if (attribution.declinedInsufficient || reasoningRes.error) {
    status = 'NEEDS_REVIEW';
  } else if (slo.burnRate < 1 && !slo.latencySliBreached && slo.merchantAnomalies.length === 0 && severity !== 'SEV-2') {
    // Canary / healthy edge case (Scenario B): chain can observe and end cleanly or stay ATTRIBUTED
    status = 'ATTRIBUTED';
    proposal = buildRemediationProposal({
      slo,
      attribution,
      changes,
      sloConfig,
      services,
      context,
      now,
      autonomyLevel: killSwitch ? 'L0' : autonomyLevel,
      killSwitch,
      remediationAdapter,
    });
  } else {
    proposal = buildRemediationProposal({
      slo,
      attribution,
      changes,
      sloConfig,
      services,
      context,
      now,
      autonomyLevel: killSwitch ? 'L0' : autonomyLevel,
      killSwitch,
      remediationAdapter,
    });

    if (proposal.blockedByController) {
      status = 'ESCALATED';
    } else if (proposal.requiresApproval) {
      status = 'AWAITING_APPROVAL';
    } else {
      status = 'PLANNING';
    }
  }

  return {
    slo,
    correlation,
    attribution,
    severity,
    severityReason,
    proposal,
    status,
    processingState: reasoningRes.error
      ? 'AI_UNAVAILABLE'
      : correlation.joinGaps.length > 0 && slo.scrapeGapDetected
        ? 'DEGRADED'
        : 'COMPLETED',
    trajectory: trajectoryRes.steps,
    aiMetadata: {
      adapterUsed: reasoningRes.adapterUsed,
      fallbackUsed: reasoningRes.fallbackUsed,
      modelName: reasoningRes.modelName,
      tokensUsed: reasoningRes.tokensUsed,
      error: reasoningRes.error,
    },
  };
}
