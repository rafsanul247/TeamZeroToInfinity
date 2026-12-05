import { z } from 'zod';

// ============================================================================
// Core Enum / Union Contracts
// ============================================================================

export const IncidentStatusSchema = z.enum([
  'DETECTED',
  'ATTRIBUTING',
  'ATTRIBUTED',
  'NEEDS_REVIEW',
  'PLANNING',
  'AWAITING_APPROVAL',
  'EXECUTING',
  'VERIFYING',
  'RESOLVED',
  'ESCALATED',
]);
export type IncidentStatus = z.infer<typeof IncidentStatusSchema>;

export const ProcessingStateSchema = z.enum([
  'PENDING',
  'RUNNING',
  'COMPLETED',
  'AI_UNAVAILABLE',
  'DEGRADED',
]);
export type ProcessingState = z.infer<typeof ProcessingStateSchema>;

export const SeverityLevelSchema = z.enum(['SEV-1', 'SEV-2', 'SEV-3', 'UNATTRIBUTED']);
export type SeverityLevel = z.infer<typeof SeverityLevelSchema>;

export const AutonomyLevelSchema = z.enum(['L0', 'L1', 'L2', 'L3']);
export type AutonomyLevel = z.infer<typeof AutonomyLevelSchema>;

export const LadderLevelSchema = z.enum([
  'retry_with_backoff',
  'refresh',
  'circuit_break',
  'fall_back',
  'roll_back',
  'quarantine',
  'escalate',
]);
export type LadderLevel = z.infer<typeof LadderLevelSchema>;

export const IdempotencyClassSchema = z.enum(['idempotent', 'non_idempotent', 'irreversible']);
export type IdempotencyClass = z.infer<typeof IdempotencyClassSchema>;

export const ApprovalStateSchema = z.enum([
  'NOT_REQUIRED',
  'PENDING',
  'APPROVED',
  'REJECTED',
  'TIMED_OUT',
  'ESCALATED',
]);
export type ApprovalState = z.infer<typeof ApprovalStateSchema>;

export const ChangeSourceSchema = z.enum(['git', 'gitops', 'k8s_audit', 'feature_flag']);
export type ChangeSource = z.infer<typeof ChangeSourceSchema>;

export const BudgetingMethodSchema = z.enum(['occurrences', 'timeslices']);
export type BudgetingMethod = z.infer<typeof BudgetingMethodSchema>;

export const ApiErrorCodeSchema = z.enum([
  'INVALID_INPUT',
  'INVALID_STATE_TRANSITION',
  'KILL_SWITCH_ACTIVE',
  'SELF_HEAL_CONFLICT',
  'RECENT_HUMAN_OR_EMERGENCY_CHANGE',
  'APPROVAL_MISSING',
  'INCIDENT_NOT_FOUND',
  'PLAN_NOT_FOUND',
  'UNKNOWN_SERVICE',
  'VERIFICATION_REQUIRED',
  'SERVICE_UNAVAILABLE',
  'INTERNAL_ERROR',
]);
export type ApiErrorCode = z.infer<typeof ApiErrorCodeSchema>;

export const ApiErrorBodySchema = z.object({
  error: ApiErrorCodeSchema,
  message: z.string(),
  detail: z.string(),
});
export type ApiErrorBody = z.infer<typeof ApiErrorBodySchema>;

// ============================================================================
// Reasoning / LLM Output Contract
// ============================================================================

export const ModelReasoningJsonSchema = z
  .object({
    narrative: z.string().min(1),
    evidence: z.array(z.string()).default([]),
    failure_mode: z.string().optional(),
  })
  .strict();
export type ModelReasoningJson = z.infer<typeof ModelReasoningJsonSchema>;

export const ReasoningOutputSchema = z.object({
  rawJson: z.string(),
  adapterUsed: z.enum(['rules', 'llm', 'fault']),
  fallbackUsed: z.boolean(),
  modelName: z.string().optional(),
  tokensUsed: z.number().int().nonnegative().optional(),
  thinkingLevel: z.enum(['low', 'medium', 'high']).optional(),
  error: z.string().optional(),
  faultRecords: z
    .array(
      z.object({
        id: z.string(),
        fault: z.string(),
        expectedGuardrail: z.string(),
        raw: z.string(),
      })
    )
    .optional(),
});
export type ReasoningOutputContract = z.infer<typeof ReasoningOutputSchema>;

// ============================================================================
// Shared Domain DTOs (API <-> Web)
// ============================================================================

export const ExclusionRuleConfigSchema = z.object({
  id: z.string(),
  enabled: z.boolean(),
  field: z.enum(['is_canary', 'mesh_rejected', 'attempt_number']),
  op: z.enum(['eq', 'gt']),
  value: z.union([z.boolean(), z.number()]),
});
export type ExclusionRuleConfig = z.infer<typeof ExclusionRuleConfigSchema>;

export const BurnRateTierConfigSchema = z.object({
  tier: z.number(),
  long: z.string(),
  short: z.string(),
  factor: z.number(),
  action: z.string(),
});
export type BurnRateTierConfig = z.infer<typeof BurnRateTierConfigSchema>;

export const SloConfigDtoSchema = z.object({
  service_id: z.string().optional(),
  serviceId: z.string().optional(),
  sli_type: z.string().optional(),
  sliType: z.enum(['availability', 'latency']).optional(),
  objective: z.union([z.number(), z.string()]),
  latency_threshold_ms: z.number().nullable().optional(),
  latencyThresholdMs: z.number().nullable().optional(),
  window_days: z.number().optional(),
  windowDays: z.number().optional(),
  budgeting_method: BudgetingMethodSchema.optional(),
  budgetingMethod: BudgetingMethodSchema.optional(),
  min_traffic_rps: z.union([z.number(), z.string()]).optional(),
  minTrafficRps: z.number().optional(),
  exclusions_config: z.array(ExclusionRuleConfigSchema).optional(),
  exclusionsConfig: z.array(ExclusionRuleConfigSchema).optional(),
  burn_rate_ladder: z.array(BurnRateTierConfigSchema).optional(),
  burnRateLadder: z.array(BurnRateTierConfigSchema).optional(),
  safety_config: z.record(z.unknown()).optional(),
  safetyConfig: z.record(z.unknown()).optional(),
});
export type SloConfigDto = z.infer<typeof SloConfigDtoSchema>;

export const EvidenceLinkDtoSchema = z.object({
  kind: z.enum(['metric', 'log', 'span', 'change']),
  id: z.string(),
  label: z.string(),
  query: z.string(),
});
export type EvidenceLinkDto = z.infer<typeof EvidenceLinkDtoSchema>;

export const SafetyCheckOutcomeDtoSchema = z.object({
  guardName: z.string(),
  passed: z.boolean(),
  blocking: z.boolean(),
  reason: z.string(),
  metadata: z.record(z.unknown()).optional(),
});
export type SafetyCheckOutcomeDto = z.infer<typeof SafetyCheckOutcomeDtoSchema>;

export const ExclusionImpactDtoSchema = z.object({
  ruleId: z.string(),
  enabled: z.boolean(),
  removedCount: z.number(),
  removedErrors: z.number(),
  indicatorWithoutRule: z.number(),
  errorRateWithoutRule: z.number(),
  burnRateWithoutRule: z.number(),
});
export type ExclusionImpactDto = z.infer<typeof ExclusionImpactDtoSchema>;

export const BurnTierEvaluationDtoSchema = z.object({
  tier: z.number(),
  longWindow: z.string(),
  shortWindow: z.string(),
  thresholdFactor: z.number(),
  longBurnRate: z.number(),
  shortBurnRate: z.number(),
  firing: z.boolean(),
  action: z.string(),
});
export type BurnTierEvaluationDto = z.infer<typeof BurnTierEvaluationDtoSchema>;

export const TimelinePointDtoSchema = z.object({
  ts: z.string(),
  rawErrorRate: z.number(),
  userVisibleErrorRate: z.number(),
  rawCount: z.number().optional(),
  userVisibleCount: z.number().optional(),
});
export type TimelinePointDto = z.infer<typeof TimelinePointDtoSchema>;

export const IncidentDtoSchema = z.object({
  id: z.string(),
  run_id: z.string(),
  service_id: z.string(),
  summary: z.string(),
  severity: SeverityLevelSchema,
  severity_reason: z.string(),
  status: IncidentStatusSchema,
  processing_state: z.string(),
  autonomy: AutonomyLevelSchema,
  user_visible_err_rate: z.number().nullable().optional(),
  internal_err_rate: z.number().nullable().optional(),
  retry_amplification: z.number().nullable().optional(),
  burn_rate_short: z.number().nullable().optional(),
  burn_rate_long: z.number().nullable().optional(),
  burn_tier: z.number().nullable().optional(),
  exclusions_breakdown: z.record(z.unknown()).default({}),
  blast_radius: z.record(z.unknown()).default({}),
  error_budget_consumed: z.union([z.number(), z.string()]),
  error_budget_remaining: z.union([z.number(), z.string()]),
  recurrence_of_id: z.string().nullable().optional(),
  reopened_count: z.number().optional(),
  created_at: z.string(),
  updated_at: z.string(),
  scenario_code: z.string().optional(),
  scenario_title: z.string().optional(),
  reading_mode: z.string().optional(),
  window_start: z.string().optional(),
  window_end: z.string().optional(),
  context_json: z.record(z.unknown()).optional(),
});
export type IncidentDto = z.infer<typeof IncidentDtoSchema>;

export const AttributionDtoSchema = z.object({
  id: z.string(),
  incident_id: z.string(),
  is_active: z.boolean(),
  declined_insufficient: z.boolean(),
  missing_evidence: z.array(z.string()).default([]),
  object_kind: z.string().nullable().optional(),
  object_name: z.string().nullable().optional(),
  field_path: z.string().nullable().optional(),
  previous_value: z.string().nullable().optional(),
  current_value: z.string().nullable().optional(),
  change_event_id: z.union([z.number(), z.string()]).nullable().optional(),
  commit_sha: z.string().nullable().optional(),
  failure_mechanism: z.string().nullable().optional(),
  narrative: z.string(),
  ruled_out: z.array(z.string()).default([]),
  candidates_ranked: z.array(z.record(z.unknown())).default([]),
  evidence_links: z.array(EvidenceLinkDtoSchema).default([]),
  proposed_by: z.string(),
  confirmed_by: z.string().nullable().optional(),
  confirmed_at: z.string().nullable().optional(),
  correction_note: z.string().nullable().optional(),
  created_at: z.string(),
});
export type AttributionDto = z.infer<typeof AttributionDtoSchema>;

export const PlanDtoSchema = z.object({
  id: z.string(),
  incident_id: z.string(),
  ladder_level: LadderLevelSchema,
  idempotency_class: IdempotencyClassSchema,
  reversibility: z.record(z.unknown()),
  blast_radius: z.record(z.unknown()),
  safety_checks: z.array(SafetyCheckOutcomeDtoSchema).default([]),
  requires_approval: z.boolean(),
  approval_state: ApprovalStateSchema,
  approval_expires_at: z.string().nullable().optional(),
  approved_by: z.string().nullable().optional(),
  approved_role: z.string().nullable().optional(),
  approval_rationale: z.string().nullable().optional(),
  edited_from_plan_id: z.string().nullable().optional(),
  edit_note: z.string().nullable().optional(),
  proposed_by: z.string(),
  created_at: z.string(),
});
export type PlanDto = z.infer<typeof PlanDtoSchema>;

export const ActionDtoSchema = z.object({
  id: z.string(),
  plan_id: z.string(),
  incident_id: z.string(),
  action_type: z.string(),
  target: z.string(),
  arguments: z.record(z.unknown()),
  idempotency_key: z.string(),
  status: z.string(),
  before_state: z.record(z.unknown()).nullable().optional(),
  after_state: z.record(z.unknown()).nullable().optional(),
  refusal_reason: z.string().nullable().optional(),
  executed_by: z.string(),
  executed_at: z.string().nullable().optional(),
  created_at: z.string(),
});
export type ActionDto = z.infer<typeof ActionDtoSchema>;

export const SagaStepDtoSchema = z.object({
  id: z.string(),
  action_id: z.string(),
  step_order: z.number(),
  step_name: z.string(),
  status: z.string(),
  compensation_cmd: z.string().nullable().optional(),
  details: z.record(z.unknown()).default({}),
  updated_at: z.string(),
});
export type SagaStepDto = z.infer<typeof SagaStepDtoSchema>;

export const VerificationDtoSchema = z.object({
  id: z.string(),
  incident_id: z.string(),
  cause_removed: z.boolean(),
  symptom_resolved: z.boolean(),
  hold_seconds: z.number(),
  hold_completed: z.boolean(),
  observed_err_rate: z.number(),
  observed_latency_ms: z.number().nullable().optional(),
  passed: z.boolean(),
  failure_reason: z.string().nullable().optional(),
  verified_by: z.string(),
  verified_at: z.string(),
});
export type VerificationDto = z.infer<typeof VerificationDtoSchema>;

export const ClosureDtoSchema = z.object({
  id: z.string(),
  incident_id: z.string(),
  verification_id: z.string(),
  recovery_summary: z.string(),
  error_budget_consumed: z.number(),
  closed_by: z.string(),
  closed_role: z.string(),
  closed_at: z.string(),
  reopened_at: z.string().nullable().optional(),
  reopen_reason: z.string().nullable().optional(),
});
export type ClosureDto = z.infer<typeof ClosureDtoSchema>;

export const HistoryEventDtoSchema = z.object({
  seq: z.union([z.number(), z.string()]),
  id: z.string(),
  entity_type: z.string(),
  entity_id: z.string(),
  event_type: z.string(),
  actor: z.string(),
  actor_role: z.string(),
  occurred_at: z.string(),
  before_values: z.record(z.unknown()).nullable().optional(),
  after_values: z.record(z.unknown()).nullable().optional(),
  note: z.string(),
});
export type HistoryEventDto = z.infer<typeof HistoryEventDtoSchema>;

export const AgentTrajectoryDtoSchema = z.object({
  id: z.string(),
  incident_id: z.string(),
  step_number: z.number(),
  role_prompt: z.string(),
  input_digest: z.string(),
  reasoning_summary: z.string(),
  tool_name: z.string().nullable().optional(),
  tool_arguments: z.record(z.unknown()).nullable().optional(),
  tool_result: z.record(z.unknown()).nullable().optional(),
  guardrail_layer: z.string().nullable().optional(),
  guardrail_status: z.string(),
  guardrail_reason: z.string().nullable().optional(),
  duration_ms: z.number(),
  tokens_used: z.number(),
  model_name: z.string().nullable().optional(),
  created_at: z.string(),
});
export type AgentTrajectoryDto = z.infer<typeof AgentTrajectoryDtoSchema>;

// ============================================================================
// HTTP Request & Response Contracts
// ============================================================================

export const HealthzResponseSchema = z.object({
  ok: z.boolean(),
  instanceId: z.string(),
  startedAt: z.string(),
});
export type HealthzResponse = z.infer<typeof HealthzResponseSchema>;

export const ReadyzResponseSchema = z.object({
  ready: z.boolean(),
  instanceId: z.string(),
  database: z.string().optional(),
  auditStore: z.string().optional(),
  worker: z
    .union([
      z.string(),
      z.object({
        id: z.string(),
        ageSeconds: z.number().nullable(),
        status: z.string(),
      }),
    ])
    .optional(),
  failedDependencies: z.array(z.string()).optional(),
  error: z.string().optional(),
});
export type ReadyzResponse = z.infer<typeof ReadyzResponseSchema>;

export const ServiceDtoSchema = z.object({
  id: z.string(),
  displayName: z.string().optional(),
  display_name: z.string().optional(),
  owningTeam: z.string().optional(),
  owning_team: z.string().optional(),
  onEdgePath: z.boolean().optional(),
  on_edge_path: z.boolean().optional(),
  measuredAt: z.string().nullable().optional(),
  measured_at: z.string().nullable().optional(),
});

export const ServiceDependencyDtoSchema = z.object({
  caller_service: z.string(),
  callee_service: z.string(),
  is_critical_path: z.boolean(),
});

export const ServicesResponseSchema = z.object({
  services: z.array(ServiceDtoSchema),
  dependencies: z.array(ServiceDependencyDtoSchema),
});
export type ServicesResponse = z.infer<typeof ServicesResponseSchema>;

export const SloResponseSchema = z.object({
  configs: z.array(SloConfigDtoSchema),
  active: SloConfigDtoSchema,
});
export type SloResponse = z.infer<typeof SloResponseSchema>;

export const UpdateSloRequestSchema = z.object({
  objective: z.number().gt(0).lt(1).optional(),
  windowDays: z.number().int().min(1).max(90).optional(),
  budgetingMethod: BudgetingMethodSchema.optional(),
  latencyThresholdMs: z.number().int().positive().optional(),
  exclusionsConfig: z.array(ExclusionRuleConfigSchema).optional(),
  actor: z.string().optional(),
});
export type UpdateSloRequest = z.infer<typeof UpdateSloRequestSchema>;

export const UpdateSloResponseSchema = z.object({
  updated: SloConfigDtoSchema,
  recomputedCount: z.number(),
  recomputed: z.array(
    z.object({
      incidentId: z.string(),
      userVisibleErrorRate: z.number(),
      burnRate: z.number(),
      activeTier: z.number().nullable(),
    })
  ),
});
export type UpdateSloResponse = z.infer<typeof UpdateSloResponseSchema>;

export const IncidentsListResponseSchema = z.object({
  instanceId: z.string(),
  incidents: z.array(IncidentDtoSchema),
  readOnlyDegraded: z.boolean().optional(),
});
export type IncidentsListResponse = z.infer<typeof IncidentsListResponseSchema>;

export const IncidentDetailResponseSchema = z.object({
  instanceId: z.string(),
  incident: IncidentDtoSchema,
  attributions: z.array(AttributionDtoSchema),
  plans: z.array(PlanDtoSchema),
  actions: z.array(ActionDtoSchema),
  sagaSteps: z.array(SagaStepDtoSchema),
  verifications: z.array(VerificationDtoSchema),
  closures: z.array(ClosureDtoSchema),
  history: z.array(HistoryEventDtoSchema),
  historyTotal: z.number().optional(),
  trajectories: z.array(AgentTrajectoryDtoSchema),
  evidenceBundle: z.object({
    changes: z.array(z.record(z.unknown())),
    logs: z.array(z.record(z.unknown())),
    spans: z.array(z.record(z.unknown())),
    metrics: z.array(z.record(z.unknown())),
  }),
  readOnlyDegraded: z.boolean().optional(),
});
export type IncidentDetailResponse = z.infer<typeof IncidentDetailResponseSchema>;

export const AttributionRequestSchema = z.object({
  object_kind: z.string().min(1).optional(),
  object_name: z.string().min(1).optional(),
  field: z.string().min(1).optional(),
  previous_value: z.string().optional(),
  current_value: z.string().optional(),
  change_event: z.string().optional(),
  actor: z.string().min(1),
  ruled_out: z.array(z.string()).default([]),
  decline: z.boolean().optional(),
  missing_evidence: z.array(z.string()).optional(),
  correction_note: z.string().optional(),
});
export type AttributionRequest = z.infer<typeof AttributionRequestSchema>;

export const AttributionResponseSchema = z.object({
  ok: z.boolean(),
  incidentId: z.string(),
  status: IncidentStatusSchema,
});
export type AttributionResponse = z.infer<typeof AttributionResponseSchema>;

export const PatchIncidentRequestSchema = z.object({
  severity: SeverityLevelSchema.optional(),
  severity_reason: z.string().min(1).optional(),
  status: z.enum(['NEEDS_REVIEW', 'PLANNING', 'ATTRIBUTING', 'ESCALATED']).optional(),
  autonomy: AutonomyLevelSchema.optional(),
  actor: z.string().min(1).default('sre-demo'),
  note: z.string().optional(),
});
export type PatchIncidentRequest = z.infer<typeof PatchIncidentRequestSchema>;

export const PatchIncidentResponseSchema = z.object({
  incident: IncidentDtoSchema,
});
export type PatchIncidentResponse = z.infer<typeof PatchIncidentResponseSchema>;

export const CreatePlanRequestSchema = z.object({
  ladder_level: LadderLevelSchema,
  target: z.string().min(1),
  to_value: z.string().min(1),
  field: z.string().min(1),
  idempotency_class: IdempotencyClassSchema.default('idempotent'),
  edited_from_plan_id: z.string().optional(),
  edit_note: z.string().optional(),
  actor: z.string().min(1).default('sre-demo'),
});
export type CreatePlanRequest = z.infer<typeof CreatePlanRequestSchema>;

export const CreatePlanResponseSchema = z.object({
  planId: z.string(),
  incidentId: z.string(),
});
export type CreatePlanResponse = z.infer<typeof CreatePlanResponseSchema>;

export const ApprovalRequestSchema = z.object({
  plan_id: z.string().min(1),
  decision: z.enum(['approve', 'reject', 'escalate', 'timeout']),
  actor: z.string().min(1),
  role: z.string().min(1).default('Platform Engineer'),
  rationale: z.string().min(1),
});
export type ApprovalRequest = z.infer<typeof ApprovalRequestSchema>;

export const ApprovalResponseSchema = z.object({
  ok: z.boolean(),
  planId: z.string(),
  approvalState: ApprovalStateSchema,
  incidentStatus: IncidentStatusSchema,
});
export type ApprovalResponse = z.infer<typeof ApprovalResponseSchema>;

export const ActionRequestSchema = z.object({
  plan_id: z.string().min(1),
  action_id: z.string().min(1).optional(),
  action: z.string().min(1),
  target: z.string().min(1),
  actor: z.string().min(1),
  role: z.string().optional(),
  idempotency_key: z.string().min(1),
  simulate_failure: z.boolean().optional(),
});
export type ActionRequest = z.infer<typeof ActionRequestSchema>;

export const GitOpsPullRequestRecordSchema = z.object({
  id: z.string(),
  repository: z.string(),
  filePath: z.string(),
  baseBranch: z.string(),
  branchName: z.string(),
  commitSha: z.string(),
  objectKind: z.string(),
  objectName: z.string(),
  fieldPath: z.string(),
  beforeValue: z.string(),
  afterValue: z.string(),
  controllerOwner: z.string(),
  controllerStatus: z.enum(['SIMULATED_SYNCED', 'NEEDS_REVIEW']),
});
export type GitOpsPullRequestRecord = z.infer<typeof GitOpsPullRequestRecordSchema>;

export const ActionResponseSchema = z.object({
  ok: z.boolean(),
  incidentId: z.string(),
  planId: z.string(),
  actionId: z.string(),
  status: z.string(),
  nextIncidentStatus: IncidentStatusSchema,
  sagaSteps: z.array(z.record(z.unknown())),
  pullRequest: GitOpsPullRequestRecordSchema.optional(),
  note: z.string(),
  servedByInstance: z.string(),
  replayed: z.boolean().optional(),
  replayCount: z.number().optional(),
});
export type ActionResponse = z.infer<typeof ActionResponseSchema>;

export const VerificationRequestSchema = z.object({
  cause_removed: z.boolean().default(true),
  observed_err_rate: z.number().min(0).max(1),
  observed_latency_ms: z.number().optional(),
  retry_still_elevating: z.boolean().default(false),
  hold_seconds: z.number().int().min(0).default(120),
  hold_completed: z.boolean().default(true),
  actor: z.string().min(1).default('verifier'),
});
export type VerificationRequest = z.infer<typeof VerificationRequestSchema>;

export const VerificationResponseSchema = z.object({
  verificationId: z.string(),
  causeRemoved: z.boolean(),
  symptomResolved: z.boolean(),
  holdSeconds: z.number(),
  holdCompleted: z.boolean(),
  observedErrRate: z.number(),
  observedLatencyMs: z.number().nullable(),
  passed: z.boolean(),
  metastableRetryStorm: z.boolean(),
  failureReason: z.string().nullable(),
  incidentStatus: IncidentStatusSchema,
});
export type VerificationResponse = z.infer<typeof VerificationResponseSchema>;

export const ClosureRequestSchema = z.object({
  recovery_summary: z.string().min(1),
  actor: z.string().min(1),
  role: z.string().min(1).default('SRE On-Call'),
});
export type ClosureRequest = z.infer<typeof ClosureRequestSchema>;

export const ClosureResponseSchema = z.object({
  ok: z.boolean(),
  incidentId: z.string(),
  status: IncidentStatusSchema,
  errorBudgetConsumed: z.union([z.number(), z.string()]),
});
export type ClosureResponse = z.infer<typeof ClosureResponseSchema>;

export const ReopenRequestSchema = z.object({
  reason: z.string().optional(),
  actor: z.string().optional(),
});
export type ReopenRequest = z.infer<typeof ReopenRequestSchema>;

export const ReopenResponseSchema = z.object({
  ok: z.boolean(),
  incidentId: z.string(),
  status: IncidentStatusSchema,
});
export type ReopenResponse = z.infer<typeof ReopenResponseSchema>;

export const PirResponseSchema = z.object({
  incidentId: z.string(),
  markdown: z.string(),
});
export type PirResponse = z.infer<typeof PirResponseSchema>;

export const ReplayRequestSchema = z.object({
  code: z.string().min(1),
  storeRequests: z.boolean().optional(),
});
export type ReplayRequest = z.infer<typeof ReplayRequestSchema>;

export const ReplayResponseSchema = z.object({
  ok: z.boolean(),
  code: z.string(),
  runId: z.string(),
  incidentId: z.string(),
});
export type ReplayResponse = z.infer<typeof ReplayResponseSchema>;

export const AdaptersConfigSchema = z.object({
  telemetry: z.enum(['fixture', 'live']),
  reasoning: z.enum(['rules', 'llm', 'fault']),
  remediation: z.enum(['simulated', 'git_pr']),
});
export type AdaptersConfig = z.infer<typeof AdaptersConfigSchema>;

export const GetAdaptersResponseSchema = z.object({
  adapters: AdaptersConfigSchema,
  livePathState: z.enum(['primary_live', 'backup_store']).optional(),
  modelName: z.string().optional(),
});
export type GetAdaptersResponse = z.infer<typeof GetAdaptersResponseSchema>;

export const PutAdaptersRequestSchema = z.object({
  telemetry: z.enum(['fixture', 'live']).optional(),
  reasoning: z.enum(['rules', 'llm', 'fault']).optional(),
  remediation: z.enum(['simulated', 'git_pr']).optional(),
  reEvaluateIncidentId: z.string().optional(),
});
export type PutAdaptersRequest = z.infer<typeof PutAdaptersRequestSchema>;

export const PutAdaptersResponseSchema = z.object({
  adapters: AdaptersConfigSchema,
});
export type PutAdaptersResponse = z.infer<typeof PutAdaptersResponseSchema>;

export const AgentControlSchema = z.object({
  kill_switch: z.boolean().default(false),
  default_autonomy: AutonomyLevelSchema.default('L1'),
  max_agent_steps: z.number().int().positive().default(12),
  max_tool_calls: z.number().int().positive().default(30),
  max_identical_plans: z.number().int().positive().default(2),
  max_actions_per_hour: z.number().int().positive().default(3),
  actor: z.string().optional(),
});
export type AgentControl = z.infer<typeof AgentControlSchema>;

export const CalibrationCaseSchema = z.object({
  incidentId: z.string(),
  scenario: z.string(),
  severity: SeverityLevelSchema,
  object: z.string(),
  field: z.string().nullable().optional(),
  mechanism: z.string().nullable().optional(),
  corrected: z.boolean(),
});

export const CalibrationResponseSchema = z.object({
  totalEvaluated: z.number(),
  attributionPrecision: z.number(),
  correctAbstentionCount: z.number(),
  evidencePathValidity: z.number(),
  operatorCorrectionsCount: z.number(),
  cases: z.array(CalibrationCaseSchema),
});
export type CalibrationResponse = z.infer<typeof CalibrationResponseSchema>;

export const PlatformAlertSchema = z.object({
  id: z.string(),
  name: z.string(),
  condition: z.string(),
  window: z.string(),
  recoveryCondition: z.string(),
  state: z.enum(['FIRING', 'CLEARED']),
  evidence: z.array(z.string()),
});

export const MetaObservabilityResponseSchema = z.object({
  instanceId: z.string(),
  platformMetrics: z.object({
    requestCount: z.number(),
    errorCount: z.number(),
    p95LatencyMs: z.number(),
    measurementMethod: z.string(),
  }),
  worker: z
    .object({
      worker_id: z.string(),
      last_seen_at: z.string(),
      status: z.string(),
      ageSeconds: z.number().nullable(),
    })
    .nullable(),
  outboxQueueDepth: z.number(),
  outboxOldestAgeSeconds: z.number().nullable().optional(),
  actionCounts: z.array(
    z.object({
      status: z.string(),
      cnt: z.union([z.string(), z.number()]),
    })
  ),
  alerts: z.array(PlatformAlertSchema),
  readOnlyDegraded: z.boolean().optional(),
});
export type MetaObservabilityResponse = z.infer<typeof MetaObservabilityResponseSchema>;

export const ExplainRequestSchema = z.object({
  targetKind: z.enum(['waterfall', 'graph_node', 'safety_guard']),
  targetId: z.string().min(1),
  evidenceIds: z.array(z.string()).default([]),
});
export type ExplainRequest = z.infer<typeof ExplainRequestSchema>;

export const ExplainResponseSchema = z.object({
  explanation: z.string(),
  adapterUsed: z.enum(['rules', 'llm', 'fault']),
  modelName: z.string(),
  cached: z.boolean(),
  evidenceIds: z.array(z.string()),
});
export type ExplainResponse = z.infer<typeof ExplainResponseSchema>;
