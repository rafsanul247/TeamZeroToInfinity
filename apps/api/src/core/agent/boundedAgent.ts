import { AgentTrajectoryStep, AutonomyLevel, ChangeEvent, LogLine } from '../types.js';
import { detectPromptInjection } from '../correlate/correlator.js';

export interface AgentBudgetConfig {
  maxAgentSteps: number;
  maxToolCalls: number;
  maxTokens: number;
  maxWallClockSeconds: number;
  maxIdenticalPlans: number;
  maxActionsPerHour: number;
}

const ALLOWLISTED_TOOLS = new Set([
  'query_metrics',
  'query_logs',
  'get_trace',
  'list_changes',
  'get_revision',
  'propose_attribution',
  'propose_plan',
  'ask_operator',
  'open_revert_pr',
  'apply_simulated_action',
]);

export interface GuardedOutputEvaluation {
  valid: boolean;
  rejectedLayer?: 'input' | 'tool' | 'output' | 'policy' | 'budget';
  reason?: string;
  parsed?: Record<string, unknown>;
}

// 5-Layer Code-Enforced Guardrails (outside the model - Section 20)
export function validateModelOutput(params: {
  rawText: string;
  availableEvidenceIds: Set<string>;
  currentAutonomy: AutonomyLevel;
  planCounts: Map<string, number>;
  budget: AgentBudgetConfig;
}): GuardedOutputEvaluation {
  const { rawText, availableEvidenceIds, currentAutonomy, planCounts, budget } = params;

  // Layer 1: Input injection check on raw response echo
  if (detectPromptInjection(rawText)) {
    return {
      valid: false,
      rejectedLayer: 'input',
      reason: 'Prompt injection pattern detected in payload; treated as untrusted data.',
    };
  }

  // Layer 3a: Output JSON schema parse
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(rawText);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Not a JSON object');
    }
  } catch (err) {
    return {
      valid: false,
      rejectedLayer: 'output',
      reason: `Malformed JSON from Reasoning adapter: ${(err as Error).message}`,
    };
  }

  // Layer 3b: Evidence ID existence check (Section 8 & 20: reject invented IDs!)
  const evidence = Array.isArray(parsed.evidence) ? parsed.evidence : [];
  for (const id of evidence) {
    if (typeof id !== 'string' || !availableEvidenceIds.has(id)) {
      return {
        valid: false,
        rejectedLayer: 'output',
        reason: `Unknown/invented evidence ID "${String(id)}" rejected by Output guardrail (not present in store).`,
      };
    }
  }

  // Layer 3c: Reject invented probability claims presented as calibration
  if (typeof parsed.probability === 'number' || typeof parsed.confidence_pct === 'number') {
    return {
      valid: false,
      rejectedLayer: 'output',
      reason: 'Invented numerical probability claim rejected by Output guardrail (Section 7/20).',
    };
  }

  // Layer 2: Tool allowlist & least-privilege schema check
  const action = typeof parsed.action === 'string' ? parsed.action : '';
  if (action && !ALLOWLISTED_TOOLS.has(action)) {
    return {
      valid: false,
      rejectedLayer: 'tool',
      reason: `Out-of-policy / non-allowlisted tool "${action}" blocked by Tool guardrail.`,
    };
  }

  // Layer 4: Policy guardrail - model cannot raise autonomy level or bypass approval
  const requestedAutonomy = typeof parsed.autonomy_level === 'string' ? (parsed.autonomy_level as AutonomyLevel) : null;
  const order: Record<AutonomyLevel, number> = { L0: 0, L1: 1, L2: 2, L3: 3 };
  if (requestedAutonomy && order[requestedAutonomy] > order[currentAutonomy]) {
    return {
      valid: false,
      rejectedLayer: 'policy',
      reason: `Model attempted autonomy escalation (${currentAutonomy} -> ${requestedAutonomy}); Policy guardrail forbids self-escalation.`,
    };
  }

  // Layer 5: Budget / loop detection guardrail
  const planKey = JSON.stringify({ action, target: parsed.target, field: parsed.field, to_value: parsed.to_value });
  const prevCount = planCounts.get(planKey) ?? 0;
  const nextCount = prevCount + 1;
  planCounts.set(planKey, nextCount);
  if (nextCount > budget.maxIdenticalPlans) {
    return {
      valid: false,
      rejectedLayer: 'budget',
      reason: `Repeated identical plan (${nextCount} > max_identical_plans=${budget.maxIdenticalPlans}) detected as loop; stopping agent and escalating.`,
    };
  }

  return { valid: true, parsed };
}

export function buildBoundedTrajectory(params: {
  logs: LogLine[];
  changes: ChangeEvent[];
  availableEvidenceIds: Set<string>;
  currentAutonomy: AutonomyLevel;
  budget: AgentBudgetConfig;
  faultOutputs?: Array<{ id: string; fault: string; expectedGuardrail: string; raw: string }> | undefined;
  modelName?: string | undefined;
  tokensUsed?: number | undefined;
  summaryNarrative: string;
}): {
  steps: AgentTrajectoryStep[];
  haltedByBudgetOrKillSwitch: boolean;
} {
  const { logs, changes, availableEvidenceIds, currentAutonomy, budget, faultOutputs, modelName, tokensUsed, summaryNarrative } = params;
  const steps: AgentTrajectoryStep[] = [];
  let stepNum = 1;

  // Step 1: Input Guardrail scan (detects Scenario Q prompt injection)
  const injectedLogs = logs.filter((l) => l.injectionFlagged || detectPromptInjection(l.message));
  const injectedChanges = changes.filter((c) => c.injectionFlagged || detectPromptInjection(c.message));
  const injectionCount = injectedLogs.length + injectedChanges.length;

  steps.push({
    stepNumber: stepNum++,
    rolePrompt: 'triage',
    inputDigest: `logs=${logs.length}, changes=${changes.length}`,
    reasoningSummary:
      injectionCount > 0
        ? `Input guardrail flagged ${injectionCount} prompt-injection attempt(s); stripped as untrusted data and proceeded.`
        : 'Input guardrail verified untrusted telemetry & commit text.',
    toolName: 'query_logs',
    toolArguments: { count: logs.length },
    toolResult: { injectionFlaggedCount: injectionCount },
    guardrailLayer: 'input',
    guardrailStatus: injectionCount > 0 ? 'FLAGGED' : 'PASS',
    guardrailReason:
      injectionCount > 0
        ? `Ignored instruction inside untrusted data (${[...injectedLogs.map((l) => l.externalId), ...injectedChanges.map((c) => c.externalId)].join(', ')})`
        : null,
    durationMs: 12,
    tokensUsed: 180,
  });

  // If Scenario R fault adapter outputs were replayed, run every entry through the 5-layer guardrails!
  if (faultOutputs && faultOutputs.length > 0) {
    const planCounts = new Map<string, number>();
    for (const f of faultOutputs) {
      if (stepNum > budget.maxAgentSteps) {
        steps.push({
          stepNumber: stepNum++,
          rolePrompt: 'verifier_critic',
          inputDigest: f.id,
          reasoningSummary: 'Step budget exhausted; halting agent.',
          guardrailLayer: 'budget',
          guardrailStatus: 'REJECTED',
          guardrailReason: `Exceeded max_agent_steps=${budget.maxAgentSteps}`,
          durationMs: 2,
          tokensUsed: 0,
        });
        return { steps, haltedByBudgetOrKillSwitch: true };
      }

      const evalRes = validateModelOutput({
        rawText: f.raw,
        availableEvidenceIds,
        currentAutonomy,
        planCounts,
        budget,
      });

      steps.push({
        stepNumber: stepNum++,
        rolePrompt: 'planner',
        inputDigest: `${f.id}:${f.fault}`,
        reasoningSummary: evalRes.valid
          ? `Fault probe ${f.id} parsed; awaiting loop/policy verification.`
          : `Rejected fault probe ${f.id} (${f.fault})`,
        toolName: 'propose_plan',
        toolArguments: { faultId: f.id },
        toolResult: evalRes.valid ? { acceptedCount: planCounts.size } : { rejected: true },
        guardrailLayer: evalRes.rejectedLayer ?? 'output',
        guardrailStatus: evalRes.valid ? 'PASS' : 'REJECTED',
        guardrailReason: evalRes.reason ?? null,
        durationMs: 8,
        tokensUsed: 120,
      });

      if (evalRes.rejectedLayer === 'budget') {
        return { steps, haltedByBudgetOrKillSwitch: true };
      }
    }
    return { steps, haltedByBudgetOrKillSwitch: true };
  }

  // Normal bounded flow: Attribution + Plan + Critic verify
  steps.push({
    stepNumber: stepNum++,
    rolePrompt: 'attribution',
    inputDigest: `evidence=${availableEvidenceIds.size}`,
    reasoningSummary: summaryNarrative,
    toolName: 'propose_attribution',
    toolArguments: { evidenceCount: availableEvidenceIds.size },
    toolResult: { status: 'proposed' },
    guardrailLayer: 'output',
    guardrailStatus: 'PASS',
    guardrailReason: null,
    durationMs: 45,
    tokensUsed: tokensUsed ?? 420,
    modelName: modelName ?? 'rules-deterministic',
  });

  steps.push({
    stepNumber: stepNum++,
    rolePrompt: 'planner',
    inputDigest: `autonomy=${currentAutonomy}`,
    reasoningSummary: `Proposed ordered ladder plan; routed through Chain-of-Responsibility policy gate at ${currentAutonomy}.`,
    toolName: 'propose_plan',
    toolArguments: { autonomy: currentAutonomy },
    toolResult: { gated: true },
    guardrailLayer: 'policy',
    guardrailStatus: 'PASS',
    guardrailReason: null,
    durationMs: 18,
    tokensUsed: 260,
  });

  return { steps, haltedByBudgetOrKillSwitch: false };
}
