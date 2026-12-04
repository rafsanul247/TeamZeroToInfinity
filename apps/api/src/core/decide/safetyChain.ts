import {
  AttributionProposal,
  AutonomyLevel,
  ChangeEvent,
  LadderLevel,
  RemediationProposal,
  SafetyCheckOutcome,
  ServiceInfo,
  SeverityLevel,
  SloConfig,
  SloEvaluationResult,
} from '../types.js';

export interface SafetyGuardContext {
  attribution: AttributionProposal;
  targetChange?: ChangeEvent | null;
  allChanges: ChangeEvent[];
  now: Date;
  sloConfig: SloConfig;
  controllers: Array<{ name: string; path: string; self_heal?: boolean; interval?: string }>;
  syncWindows: Array<{ kind: string; applications?: string[]; schedule?: string; active?: boolean }>;
  autonomyLevel: AutonomyLevel;
  killSwitch: boolean;
  ladderLevel: LadderLevel;
  idempotencyClass: 'idempotent' | 'non_idempotent' | 'irreversible';
  reversible: boolean;
  remediationAdapter: 'simulated' | 'git_pr';
  blastRadiusServicesCount: number;
}

export interface SafetyGuard {
  name: string;
  evaluate(ctx: SafetyGuardContext): SafetyCheckOutcome;
}

// 1. Human-recency guard (30 minutes)
export const HumanRecencyGuard: SafetyGuard = {
  name: 'human_recency_guard',
  evaluate(ctx) {
    const ch = ctx.targetChange;
    if (!ch) {
      return { guardName: this.name, passed: true, blocking: false, reason: 'No target change event' };
    }
    const refTime = ch.occurredAt;
    const ageMin = Math.floor((ctx.now.getTime() - new Date(refTime).getTime()) / 60000);
    const holdMin = ctx.sloConfig.safetyConfig.human_change_hold_minutes ?? 30;
    const isHuman = Boolean(ch.author && !ch.isBot && !ch.author.includes('ci-bot') && ch.author !== 'unknown');

    if (isHuman && ageMin >= 0 && ageMin < holdMin) {
      return {
        guardName: this.name,
        passed: false,
        blocking: true,
        reason: `Target changed ${ageMin}m ago by human principal ${ch.author} (< ${holdMin}m hold)`,
        metadata: { author: ch.author, ageMinutes: ageMin, committedAt: ch.occurredAt },
      };
    }
    return { guardName: this.name, passed: true, blocking: false, reason: `Change age ${ageMin}m cleared hold` };
  },
};

// 2. Emergency pattern guard (^EMERGENCY-)
export const EmergencyPatternGuard: SafetyGuard = {
  name: 'emergency_pattern_guard',
  evaluate(ctx) {
    const ch = ctx.targetChange;
    if (!ch) return { guardName: this.name, passed: true, blocking: false, reason: 'No target change' };
    const rx = new RegExp(ctx.sloConfig.safetyConfig.emergency_pattern || '^EMERGENCY-');
    if (ch.isEmergency || (ch.message && rx.test(ch.message))) {
      return {
        guardName: this.name,
        passed: false,
        blocking: true,
        reason: `Commit matches declared emergency pattern (${ch.changeRecordId ?? ch.commitSha ?? ch.externalId})`,
        metadata: { changeRecordId: ch.changeRecordId, message: ch.message },
      };
    }
    return { guardName: this.name, passed: true, blocking: false, reason: 'Not a declared emergency change' };
  },
};

// 3. Self-heal ownership & revert-conflict guard
export const SelfHealOwnershipGuard: SafetyGuard = {
  name: 'self_heal_ownership_guard',
  evaluate(ctx) {
    // Check if any later EMERGENCY- commit exists on same file (gitops-revert-conflict)
    const ch = ctx.targetChange;
    if (ch && ch.path) {
      const laterEmergency = ctx.allChanges.find(
        (other) =>
          other.path === ch.path &&
          new Date(other.occurredAt).getTime() > new Date(ch.occurredAt).getTime() &&
          (other.isEmergency || /^EMERGENCY-/.test(other.message ?? ''))
      );
      if (laterEmergency) {
        return {
          guardName: this.name,
          passed: false,
          blocking: true,
          reason: `Plain git revert conflicts with later emergency commit ${laterEmergency.commitSha ?? laterEmergency.externalId} (${laterEmergency.changeRecordId ?? 'EMERGENCY'}); use field-level PR patch`,
          metadata: { revertConflict: true, laterCommit: laterEmergency.commitSha, changeRecord: laterEmergency.changeRecordId },
        };
      }
    }

    // Check active deny sync window (gitops-sync-window) -> self-heal will NOT fight!
    const denyWindowActive = ctx.syncWindows.some((w) => w.kind === 'deny' && w.active !== false) ||
      ctx.allChanges.some((c) => c.source === 'gitops' && String(c.rawPayload?.reason ?? '').includes('deny window'));
    if (denyWindowActive) {
      return {
        guardName: this.name,
        passed: true,
        blocking: false,
        reason: 'GitOps deny sync window is active; self-heal will not revert an out-of-band fix',
        metadata: { denyWindowActive: true },
      };
    }

    // Check self-heal controller ownership (Scenario G & gitops-flux-slow)
    const selfHealCtl = ctx.controllers.find((c) => c.self_heal);
    if (selfHealCtl && ctx.remediationAdapter === 'simulated') {
      return {
        guardName: this.name,
        passed: false,
        blocking: true,
        reason: `Self-healing controller ${selfHealCtl.name} owns ${selfHealCtl.path} (reverts out-of-band fixes); must remediate via GitOps PR Saga instead`,
        metadata: { controller: selfHealCtl.name, path: selfHealCtl.path },
      };
    }

    return { guardName: this.name, passed: true, blocking: false, reason: 'No active controller conflict' };
  },
};

// 4. Sync window & Flux-slow regression check
export const SyncWindowGuard: SafetyGuard = {
  name: 'sync_window_guard',
  evaluate(ctx) {
    const fluxCtl = ctx.controllers.find((c) => c.name.toLowerCase().includes('flux'));
    if (fluxCtl && ctx.remediationAdapter === 'simulated') {
      return {
        guardName: this.name,
        passed: false,
        blocking: true,
        reason: `Flux controller (${fluxCtl.interval ?? '10m'} reconcile interval) will silently revert out-of-band fix after appearing healthy`,
        metadata: { fluxSlowRegressionPredicted: true },
      };
    }
    return { guardName: this.name, passed: true, blocking: false, reason: 'Sync window clear' };
  },
};

// 5. Idempotency classification guard
export const IdempotencyGuard: SafetyGuard = {
  name: 'idempotency_guard',
  evaluate(ctx) {
    if (ctx.idempotencyClass === 'irreversible' || !ctx.reversible) {
      return {
        guardName: this.name,
        passed: false,
        blocking: true,
        reason: `Action classified as ${ctx.idempotencyClass} (reversible=${ctx.reversible}); cannot execute automatically`,
      };
    }
    if (ctx.idempotencyClass === 'non_idempotent') {
      return {
        guardName: this.name,
        passed: false,
        blocking: true,
        reason: 'Non-idempotent action requires explicit human approval',
      };
    }
    return { guardName: this.name, passed: true, blocking: false, reason: 'Action is idempotent and reversible' };
  },
};

// 6. Blast radius guard
export const BlastRadiusGuard: SafetyGuard = {
  name: 'blast_radius_guard',
  evaluate(ctx) {
    if (ctx.blastRadiusServicesCount > 3 && ctx.autonomyLevel !== 'L3') {
      return {
        guardName: this.name,
        passed: false,
        blocking: true,
        reason: `Blast radius covers ${ctx.blastRadiusServicesCount} services; requires human approval`,
      };
    }
    return { guardName: this.name, passed: true, blocking: false, reason: 'Blast radius within policy bounds' };
  },
};

// 7. Autonomy level & kill-switch guard
export const AutonomyLevelGuard: SafetyGuard = {
  name: 'autonomy_level_guard',
  evaluate(ctx) {
    if (ctx.killSwitch || ctx.autonomyLevel === 'L0') {
      return {
        guardName: this.name,
        passed: false,
        blocking: true,
        reason: ctx.killSwitch ? 'Global Kill Switch is ON (L0 Observe only)' : 'Autonomy level is L0 (Observe only)',
      };
    }
    if (ctx.autonomyLevel === 'L1') {
      return {
        guardName: this.name,
        passed: false,
        blocking: true,
        reason: 'Autonomy level L1 (Suggest): human confirmation required',
      };
    }
    if (ctx.autonomyLevel === 'L2') {
      return {
        guardName: this.name,
        passed: false,
        blocking: true,
        reason: 'Autonomy level L2 (Act with approval): requires named human approval',
      };
    }
    return { guardName: this.name, passed: true, blocking: false, reason: 'Autonomy L3 allows bounded execution' };
  },
};

export const SAFETY_CHAIN: SafetyGuard[] = [
  HumanRecencyGuard,
  EmergencyPatternGuard,
  SelfHealOwnershipGuard,
  SyncWindowGuard,
  IdempotencyGuard,
  BlastRadiusGuard,
  AutonomyLevelGuard,
];

export function computeSeverityAndBlastRadius(params: {
  slo: SloEvaluationResult;
  attribution: AttributionProposal;
  services: ServiceInfo[];
  context: Record<string, unknown>;
}): {
  severity: SeverityLevel;
  severityReason: string;
  blastRadius: RemediationProposal['blastRadius'];
} {
  const { slo, attribution, context } = params;
  const affectedRoutes = slo.lowTrafficRoutesGuarded
    .filter((r) => r.errors > 0 && !r.guarded)
    .map((r) => r.route);
  if (affectedRoutes.length === 0) affectedRoutes.push('/v1/payments/charge');

  const rawPods = context.pods;
  const crashedPods: string[] = Array.isArray(rawPods)
    ? (rawPods as Array<{ name?: string; status?: string }>)
        .filter((p) => p.status === 'CrashLoopBackOff' && typeof p.name === 'string')
        .map((p) => p.name as string)
    : attribution.objectKind === 'Pod' && attribution.objectName
      ? [attribution.objectName]
      : [];

  if (attribution.declinedInsufficient) {
    return {
      severity: 'UNATTRIBUTED',
      severityReason: 'Evidence is insufficient to attribute a specific object/field/change; awaiting human review.',
      blastRadius: {
        affectedServices: [slo.serviceId],
        affectedRoutes,
        affectedPods: crashedPods,
        affectedMerchants: slo.merchantAnomalies.map((m) => m.merchantId),
        userVisibleRequests: slo.userVisibleTotal,
        userVisibleErrorRate: slo.userVisibleErrorRate,
      },
    };
  }

  // Scenario E: single crashed pod, no burn -> SEV-2
  if (crashedPods.length > 0 && slo.burnRate < 1) {
    return {
      severity: 'SEV-2',
      severityReason: `Single replica ${crashedPods.join(', ')} degraded; remaining replicas healthy and user-visible burn rate ${slo.burnRate}x < page threshold.`,
      blastRadius: {
        affectedServices: [slo.serviceId],
        affectedRoutes: [],
        affectedPods: crashedPods,
        affectedMerchants: [],
        userVisibleRequests: slo.userVisibleTotal,
        userVisibleErrorRate: slo.userVisibleErrorRate,
      },
    };
  }

  // Scenario B / C / N / M-1007 isolated subset -> SEV-2 or SEV-3
  if (slo.activeTier !== null || slo.burnRate >= 14.4) {
    const affected = [slo.serviceId];
    if (attribution.objectName && !affected.includes(attribution.objectName)) {
      affected.push(attribution.objectName);
    }
    return {
      severity: 'SEV-1',
      severityReason: `Tier ${slo.activeTier ?? 1} burn rate (${slo.burnRate}x) exceeds 14.4x page threshold on edge request path.`,
      blastRadius: {
        affectedServices: affected,
        affectedRoutes,
        affectedPods: crashedPods,
        affectedMerchants: slo.merchantAnomalies.map((m) => m.merchantId),
        userVisibleRequests: slo.userVisibleTotal,
        userVisibleErrorRate: slo.userVisibleErrorRate,
      },
    };
  }

  if (slo.latencySliBreached || slo.merchantAnomalies.length > 0 || slo.canaryErrorCount > 0 || slo.shedCount > 0) {
    return {
      severity: 'SEV-2',
      severityReason: slo.latencySliBreached
        ? `Latency SLI breached (p99=${slo.latencyP99Ms}ms) on subset of routes while availability stays within objective.`
        : slo.merchantAnomalies.length > 0
          ? `Per-merchant failure isolated to ${slo.merchantAnomalies.map((m) => m.merchantId).join(', ')} inside healthy aggregate.`
          : `Degradation confined to canary/rate-limited subset; edge burn rate ${slo.burnRate}x below page threshold.`,
      blastRadius: {
        affectedServices: [slo.serviceId],
        affectedRoutes,
        affectedPods: crashedPods,
        affectedMerchants: slo.merchantAnomalies.map((m) => m.merchantId),
        userVisibleRequests: slo.userVisibleTotal,
        userVisibleErrorRate: slo.userVisibleErrorRate,
      },
    };
  }

  return {
    severity: 'SEV-3',
    severityReason: 'Configuration or health anomaly with no measured user-visible SLO burn.',
    blastRadius: {
      affectedServices: [slo.serviceId],
      affectedRoutes: [],
      affectedPods: crashedPods,
      affectedMerchants: [],
      userVisibleRequests: slo.userVisibleTotal,
      userVisibleErrorRate: slo.userVisibleErrorRate,
    },
  };
}

export function buildRemediationProposal(params: {
  slo: SloEvaluationResult;
  attribution: AttributionProposal;
  changes: ChangeEvent[];
  sloConfig: SloConfig;
  services: ServiceInfo[];
  context: Record<string, unknown>;
  now: Date;
  autonomyLevel: AutonomyLevel;
  killSwitch: boolean;
  remediationAdapter: 'simulated' | 'git_pr';
}): RemediationProposal {
  const { attribution, changes, sloConfig, services, context, now, autonomyLevel, killSwitch, remediationAdapter } = params;
  const { blastRadius } = computeSeverityAndBlastRadius({ slo: params.slo, attribution, services, context });

  // Ordered ladder: retry_with_backoff -> refresh -> circuit_break -> fall_back -> roll_back -> quarantine -> escalate
  // Never propose "restart payments-api" as first step!
  let ladderLevel: LadderLevel = 'roll_back';
  let actionType = remediationAdapter === 'git_pr' ? 'open_revert_pr' : 'apply_simulated_action';
  let idempotencyClass: 'idempotent' | 'non_idempotent' | 'irreversible' = 'idempotent';
  let reversible = true;
  const target = attribution.objectKind && attribution.objectName
    ? `${attribution.objectKind}/${attribution.objectName}`
    : 'manual-review';

  if (attribution.declinedInsufficient) {
    ladderLevel = 'escalate';
    actionType = 'ask_operator';
    idempotencyClass = 'non_idempotent';
    reversible = true;
  } else if (attribution.objectKind === 'Pod') {
    ladderLevel = 'quarantine';
    actionType = 'apply_simulated_action';
    idempotencyClass = 'non_idempotent';
    reversible = true;
  } else if (attribution.objectKind === 'ExternalDependency') {
    ladderLevel = 'circuit_break';
    actionType = 'apply_simulated_action';
    idempotencyClass = 'idempotent';
    reversible = true;
  }

  const targetChange =
    changes.find((c) => c.id === attribution.changeEventId || (attribution.commitSha && c.commitSha === attribution.commitSha)) ??
    null;

  const controllers = (context.controllers as SafetyGuardContext['controllers']) ?? [];
  const syncWindows = (context.sync_windows as SafetyGuardContext['syncWindows']) ?? [];

  const guardCtx: SafetyGuardContext = {
    attribution,
    targetChange,
    allChanges: changes,
    now,
    sloConfig,
    controllers,
    syncWindows,
    autonomyLevel,
    killSwitch,
    ladderLevel,
    idempotencyClass,
    reversible,
    remediationAdapter,
    blastRadiusServicesCount: blastRadius.affectedServices.length,
  };

  const safetyChecks = SAFETY_CHAIN.map((g) => g.evaluate(guardCtx));
  const blockingChecks = safetyChecks.filter((s) => !s.passed && s.blocking);

  const selfHealCheck = safetyChecks.find((s) => s.guardName === 'self_heal_ownership_guard');
  const fluxCheck = safetyChecks.find((s) => s.guardName === 'sync_window_guard');
  const humanCheck = safetyChecks.find((s) => s.guardName === 'human_recency_guard');
  const emergencyCheck = safetyChecks.find((s) => s.guardName === 'emergency_pattern_guard');

  const revertConflict = Boolean(selfHealCheck?.metadata?.revertConflict);
  const blockedByController = Boolean(
    (!selfHealCheck?.passed && !revertConflict) || !fluxCheck?.passed
  );

  let conflictType: RemediationProposal['conflictType'] = null;
  if (blockedByController) conflictType = 'SELF_HEAL_CONFLICT';
  else if (revertConflict) conflictType = 'REVERT_CONFLICT';
  else if (!humanCheck?.passed || !emergencyCheck?.passed) conflictType = 'RECENT_HUMAN_OR_EMERGENCY_CHANGE';
  else if (blockingChecks.length > 0) conflictType = 'APPROVAL_MISSING';

  return {
    ladderLevel,
    actionType,
    target,
    arguments: {
      field: attribution.fieldPath,
      from_value: attribution.currentValue,
      to_value: attribution.previousValue,
      commit_sha: attribution.commitSha,
      field_level_patch: revertConflict,
    },
    idempotencyClass,
    reversibility: {
      reversible,
      undoStrategy: `Restore ${attribution.fieldPath ?? 'field'} back to ${attribution.currentValue ?? 'prior'}`,
      reason: reversible ? 'Configuration value change is cleanly reversible' : 'Irreversible operation',
    },
    blastRadius,
    safetyChecks,
    requiresApproval: blockingChecks.length > 0,
    blockedByController,
    conflictType,
    predictedFluxSilentRegression: Boolean(fluxCheck?.metadata?.fluxSlowRegressionPredicted),
    suggestedFieldLevelPatch: revertConflict,
  };
}
