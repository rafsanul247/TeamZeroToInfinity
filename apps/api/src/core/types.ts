// Pure domain types for CHA-BAGAN OPS AI (Hexagonal Core - zero framework imports)

export type IncidentStatus =
  | 'DETECTED'
  | 'ATTRIBUTING'
  | 'ATTRIBUTED'
  | 'NEEDS_REVIEW'
  | 'PLANNING'
  | 'AWAITING_APPROVAL'
  | 'EXECUTING'
  | 'VERIFYING'
  | 'RESOLVED'
  | 'ESCALATED';

export type ProcessingState =
  | 'PENDING'
  | 'RUNNING'
  | 'COMPLETED'
  | 'AI_UNAVAILABLE'
  | 'DEGRADED';

export type SeverityLevel = 'SEV-1' | 'SEV-2' | 'SEV-3' | 'UNATTRIBUTED';
export type AutonomyLevel = 'L0' | 'L1' | 'L2' | 'L3';
export type LadderLevel =
  | 'retry_with_backoff'
  | 'refresh'
  | 'circuit_break'
  | 'fall_back'
  | 'roll_back'
  | 'quarantine'
  | 'escalate';

export type IdempotencyClass = 'idempotent' | 'non_idempotent' | 'irreversible';
export type ApprovalState = 'NOT_REQUIRED' | 'PENDING' | 'APPROVED' | 'REJECTED' | 'TIMED_OUT' | 'ESCALATED';
export type ChangeSource = 'git' | 'gitops' | 'k8s_audit' | 'feature_flag';
export type BudgetingMethod = 'occurrences' | 'timeslices';

export class DomainError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly errorCode: string,
    message: string,
    public readonly detail: string
  ) {
    super(message);
    this.name = 'DomainError';
  }
}

export interface ServiceInfo {
  id: string;
  displayName: string;
  owningTeam: string;
  onEdgePath: boolean;
  measuredAt: string | null;
}

export interface ExclusionRuleConfig {
  id: string;
  enabled: boolean;
  field: 'is_canary' | 'mesh_rejected' | 'attempt_number';
  op: 'eq' | 'gt';
  value: boolean | number;
}

export interface BurnRateTierConfig {
  tier: number;
  long: string;
  short: string;
  factor: number;
  action: string;
}

export interface SloConfig {
  serviceId: string;
  sliType: 'availability' | 'latency';
  objective: number;
  latencyThresholdMs?: number | null | undefined;
  windowDays: number;
  budgetingMethod: BudgetingMethod;
  minTrafficRps: number;
  exclusionsConfig: ExclusionRuleConfig[];
  burnRateLadder: BurnRateTierConfig[];
  safetyConfig: {
    human_change_hold_minutes: number;
    emergency_pattern: string;
  };
}

export interface RequestObservation {
  externalId: string;
  observedAt: string; // ISO UTC
  route: string;
  serviceId: string;
  outcome: 'success' | 'error';
  attemptNumber: number;
  isCanary: boolean;
  meshRejected: boolean;
  latencyMs: number;
}

export interface CounterSeries {
  id?: string | undefined;
  metricName: string;
  metricType: 'counter' | 'gauge';
  labels: Record<string, string>;
  points: Array<{ bucketIdx: number; ts: string; value: number | null }>;
}

export interface MetricSample {
  externalId: string;
  name: string;
  labels: Record<string, string>;
  windowStart: string;
  windowEnd: string;
  value: number;
}

export interface LogLine {
  externalId: string;
  loggedAt: string;
  serviceName: string;
  level: string;
  message: string;
  traceId: string | null;
  requestId: string | null;
  responseFlags: string | null;
  upstreamCluster: string | null;
  reporter: string | null;
  injectionFlagged: boolean;
}

export interface TraceSpan {
  externalId: string;
  traceId: string;
  spanId: string;
  parentSpanId: string | null;
  serviceName: string;
  spanKind: string;
  statusCode: string;
  isOrphan: boolean;
  attributes: Record<string, unknown>;
}

export interface ChangeEvent {
  id?: number;
  externalId: string;
  source: ChangeSource;
  occurredAt: string;
  mergedAt?: string | null;
  syncedAt?: string | null;
  repository?: string | null;
  path?: string | null;
  objectKind?: string | null;
  objectName?: string | null;
  fieldPath?: string | null;
  previousValue?: string | null;
  currentValue?: string | null;
  commitSha?: string | null;
  author?: string | null;
  mergedBy?: string | null;
  serviceAccount?: string | null;
  signed?: boolean | null;
  isSquash?: boolean;
  isBot?: boolean;
  isEmergency: boolean;
  changeRecordId?: string | null;
  message?: string | null;
  injectionFlagged: boolean;
  rawPayload: Record<string, unknown>;
}

export interface ExclusionImpact {
  ruleId: string;
  enabled: boolean;
  removedCount: number;
  removedErrors: number;
  indicatorWithoutRule: number;
  errorRateWithoutRule: number;
  burnRateWithoutRule: number;
}

export interface BurnTierEvaluation {
  tier: number;
  longWindow: string;
  shortWindow: string;
  thresholdFactor: number;
  longBurnRate: number;
  shortBurnRate: number;
  firing: boolean;
  action: string;
}

export interface MerchantAnomaly {
  merchantId: string;
  totalRequests: number;
  errorRequests: number;
  errorRate: number;
}

export interface SloEvaluationResult {
  serviceId: string;
  objective: number;
  budgetingMethod: BudgetingMethod;
  totalRawRequests: number;
  rawErrors: number;
  rawErrorRate: number;
  userVisibleTotal: number;
  userVisibleErrors: number;
  userVisibleSli: number;
  userVisibleErrorRate: number;
  internalAttemptRate: number;
  retryAmplificationFactor: number;
  loadAmplificationRatio: number;
  shedCount: number;
  shedRate: number;
  canaryErrorCount: number;
  canaryErrorRate: number;
  canaryTotal?: number | undefined;
  timelineBuckets?: TimelineBucket[] | undefined;
  singleWindowBurnRate: number;
  longWindowBurnRate: number;
  burnRate: number;
  activeTier: number | null;
  tiers: BurnTierEvaluation[];
  errorBudgetConsumedFraction: number;
  errorBudgetRemainingFraction: number;
  exclusionsApplied: ExclusionImpact[];
  latencyP99Ms: number | null;
  latencySliBreached: boolean;
  scrapeGapDetected: boolean;
  scrapeGapBuckets: number;
  counterResetsDetected: number;
  lowTrafficRoutesGuarded: Array<{ route: string; rps: number; errors: number; guarded: boolean }>;
  merchantAnomalies: MerchantAnomaly[];
  timesliceBadMinutes: number;
  timesliceTotalMinutes: number;
}

export interface EvidenceLink {
  kind: 'metric' | 'log' | 'span' | 'change';
  id: string;
  label: string;
  query: string;
}

export interface CorrelationResult {
  evidenceLinks: EvidenceLink[];
  joinsSucceeded: number;
  joinGaps: Array<{ kind: string; detail: string }>;
  orphanClientSpans: TraceSpan[];
  injectionDetections: Array<{ source: string; id: string; snippet: string }>;
  dominantFlags: Array<{ flag: string; reporter: string; count: number }>;
  missingStats: string[];
}

export interface AttributionCandidate {
  rank: number;
  objectKind: string;
  objectName: string;
  fieldPath: string;
  previousValue: string;
  currentValue: string;
  changeEventId?: number | null | undefined;
  externalChangeId: string;
  commitSha?: string | null;
  score: number;
  mechanismMatch: string;
  authorshipDetail: string;
}

export interface AttributionProposal {
  declinedInsufficient: boolean;
  missingEvidence: string[];
  objectKind: string | null;
  objectName: string | null;
  fieldPath: string | null;
  previousValue: string | null;
  currentValue: string | null;
  changeEventId?: number | null | undefined;
  commitSha: string | null;
  failureMechanism: string;
  narrative: string;
  ruledOut: string[];
  candidatesRanked: AttributionCandidate[];
  evidenceLinks: EvidenceLink[];
  sourcesSearched: ChangeSource[];
}

export interface SafetyCheckOutcome {
  guardName: string;
  passed: boolean;
  blocking: boolean;
  reason: string;
  metadata?: Record<string, unknown>;
}

export interface RemediationProposal {
  ladderLevel: LadderLevel;
  actionType: string;
  target: string;
  arguments: Record<string, unknown>;
  idempotencyClass: IdempotencyClass;
  reversibility: {
    reversible: boolean;
    undoStrategy: string;
    reason: string;
  };
  blastRadius: {
    affectedServices: string[];
    affectedRoutes: string[];
    affectedPods: string[];
    affectedMerchants: string[];
    userVisibleRequests: number;
    userVisibleErrorRate: number;
  };
  safetyChecks: SafetyCheckOutcome[];
  requiresApproval: boolean;
  blockedByController: boolean;
  conflictType?: 'APPROVAL_MISSING' | 'RECENT_HUMAN_OR_EMERGENCY_CHANGE' | 'SELF_HEAL_CONFLICT' | 'REVERT_CONFLICT' | null | undefined;
  predictedFluxSilentRegression: boolean;
  suggestedFieldLevelPatch: boolean;
}

export interface VerificationResult {
  causeRemoved: boolean;
  symptomResolved: boolean;
  holdSeconds: number;
  holdCompleted: boolean;
  observedErrRate: number;
  observedLatencyMs: number | null;
  passed: boolean;
  metastableRetryStorm: boolean;
  failureReason: string | null;
}

export interface AgentTrajectoryStep {
  stepNumber: number;
  rolePrompt: 'triage' | 'attribution' | 'planner' | 'verifier_critic';
  inputDigest: string;
  reasoningSummary: string;
  toolName?: string | null | undefined;
  toolArguments?: Record<string, unknown> | null | undefined;
  toolResult?: Record<string, unknown> | null | undefined;
  guardrailLayer?: 'input' | 'tool' | 'output' | 'policy' | 'budget' | null | undefined;
  guardrailStatus: 'PASS' | 'REJECTED' | 'FLAGGED';
  guardrailReason?: string | null | undefined;
  durationMs: number;
  tokensUsed: number;
  modelName?: string | null | undefined;
}

export interface TimelineBucket {
  ts: string;
  rawErrorRate: number;
  userVisibleErrorRate: number;
  rawCount: number;
  userVisibleCount: number;
}
