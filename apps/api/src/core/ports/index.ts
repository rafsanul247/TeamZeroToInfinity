import {
  AgentTrajectoryStep,
  AttributionProposal,
  ChangeEvent,
  CounterSeries,
  EvidenceLink,
  IncidentStatus,
  LogLine,
  MetricSample,
  RequestObservation,
  ServiceInfo,
  SloConfig,
  TraceSpan,
} from '../types.js';

export interface MetricsQueryPort {
  getRequests(runId: string): Promise<RequestObservation[]>;
  getCounters(runId: string): Promise<CounterSeries[]>;
  getMetricSamples(runId: string): Promise<MetricSample[]>;
  buildPromQlQuery(metric: string, labels: Record<string, string>): string;
}

export interface LogQueryPort {
  getLogs(runId: string): Promise<LogLine[]>;
  buildLogQlQuery(service: string, traceId?: string | null): string;
}

export interface TraceQueryPort {
  getSpans(runId: string): Promise<TraceSpan[]>;
  buildTraceQlQuery(traceId: string): string;
}

export interface ChangeEventPort {
  listChangeEvents(runId: string): Promise<ChangeEvent[]>;
}

export interface ReasoningInput {
  runId: string;
  scenarioCode: string;
  context: Record<string, unknown>;
  sloSummary: {
    userVisibleErrorRate: number;
    burnRate: number;
    latencyP99Ms: number | null;
  };
  logs: LogLine[];
  spans: TraceSpan[];
  changes: ChangeEvent[];
  availableEvidenceIds: Set<string>;
}

export interface ReasoningOutput {
  rawJson: string;
  adapterUsed: 'rules' | 'llm' | 'fault';
  fallbackUsed: boolean;
  modelName?: string | undefined;
  tokensUsed?: number | undefined;
  thinkingLevel?: 'low' | 'medium' | 'high' | undefined;
  error?: string | undefined;
  proposal?: AttributionProposal | undefined;
  faultRecords?: Array<{ id: string; fault: string; expectedGuardrail: string; raw: string }> | undefined;
}

export interface ReasoningPort {
  reason(input: ReasoningInput): Promise<ReasoningOutput>;
}

export interface RemediationExecutionRequest {
  incidentId: string;
  planId: string;
  actionId: string;
  actionType: string;
  target: string;
  arguments: Record<string, unknown>;
  dryRun: boolean;
  idempotencyKey: string;
}

export interface GitOpsPullRequestRecord {
  id: string;
  repository: string;
  filePath: string;
  baseBranch: string;
  branchName: string;
  commitSha: string;
  objectKind: string;
  objectName: string;
  fieldPath: string;
  beforeValue: string;
  afterValue: string;
  controllerOwner: string;
  controllerStatus: 'SIMULATED_SYNCED' | 'NEEDS_REVIEW';
}

export interface RemediationExecutionResult {
  executed: boolean;
  adapterUsed: 'simulated' | 'git_pr';
  beforeState: Record<string, unknown>;
  afterState: Record<string, unknown>;
  requiresReview?: boolean | undefined;
  prNumber?: string | undefined;
  pullRequest?: GitOpsPullRequestRecord | undefined;
  note: string;
}

export interface RemediationPort {
  execute(req: RemediationExecutionRequest): Promise<RemediationExecutionResult>;
}

export interface NotificationPort {
  notify(channel: string, payload: Record<string, unknown>): Promise<void>;
}

export interface AuditEventInput {
  entityType: 'incident' | 'plan' | 'action' | 'agent';
  entityId: string;
  eventType: string;
  actor: string;
  actorRole: string;
  beforeValues?: Record<string, unknown> | null | undefined;
  afterValues?: Record<string, unknown> | null | undefined;
  note: string;
}

export interface AuditStorePort {
  appendHistory(event: AuditEventInput): Promise<void>;
  recordTrajectory(incidentId: string, steps: AgentTrajectoryStep[]): Promise<void>;
  updateIncidentStatus(incidentId: string, nextStatus: IncidentStatus): Promise<void>;
}

export interface ClockPort {
  now(): Date;
  nowIso(): string;
}

export interface IncidentCommandPort {
  getServices(): Promise<ServiceInfo[]>;
  getSloConfig(serviceId: string): Promise<SloConfig>;
}

export interface EvidenceStoreHelper {
  exists(id: string): boolean;
  listLinks(): EvidenceLink[];
}
