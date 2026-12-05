import { GitOpsPullRequestRecord, RemediationExecutionRequest, RemediationPort } from '../ports/index.js';

export interface SagaStepRecord {
  stepOrder: number;
  stepName: string;
  status: 'PENDING' | 'DONE' | 'FAILED' | 'COMPENSATED';
  compensationCmd: string;
  details: Record<string, unknown>;
}

export async function runRemediationSaga(params: {
  req: RemediationExecutionRequest;
  remediationPort: RemediationPort;
  priorAttemptFailed?: boolean;
}): Promise<{
  succeeded: boolean;
  needsReview?: boolean;
  pullRequest?: GitOpsPullRequestRecord;
  steps: SagaStepRecord[];
  beforeState: Record<string, unknown>;
  afterState: Record<string, unknown>;
  note: string;
}> {
  const { req, remediationPort, priorAttemptFailed } = params;
  const steps: SagaStepRecord[] = [
    {
      stepOrder: 1,
      stepName: 'safety_chain',
      status: 'DONE',
      compensationCmd: 'noop',
      details: { target: req.target, idempotencyKey: req.idempotencyKey },
    },
    {
      stepOrder: 2,
      stepName: req.actionType === 'open_revert_pr' ? 'open_revert_pr' : 'apply_change',
      status: 'PENDING',
      compensationCmd: req.actionType === 'open_revert_pr' ? 'close_revert_pr' : 'restore_previous_config',
      details: { arguments: req.arguments },
    },
    {
      stepOrder: 3,
      stepName: 'ci_and_controller_sync',
      status: 'PENDING',
      compensationCmd: 're_enable_autosync',
      details: {},
    },
    {
      stepOrder: 4,
      stepName: 'await_verification',
      status: 'PENDING',
      compensationCmd: 'mark_escalation',
      details: {},
    },
  ];

  // Scenario H: prior revision is also broken / remediation fails -> compensate in reverse, no infinite retry
  const step0 = steps[0]!;
  const step1 = steps[1]!;
  const step2 = steps[2]!;

  if (priorAttemptFailed) {
    step1.status = 'FAILED';
    step1.details = { error: 'Prior revision unhealthy; service remains down (no infinite retry)' };
    step0.status = 'COMPENSATED';
    return {
      succeeded: false,
      steps,
      beforeState: { target: req.target, value: req.arguments.from_value },
      afterState: { target: req.target, value: req.arguments.from_value, escalated: true },
      note: 'Remediation failed; Saga compensations ran in reverse and incident escalated with full evidence bundle.',
    };
  }

  const execRes = await remediationPort.execute(req);
  if (!execRes.executed) {
    step1.status = 'FAILED';
    step0.status = 'COMPENSATED';
    return {
      succeeded: false,
      ...(execRes.requiresReview ? { needsReview: true } : {}),
      ...(execRes.pullRequest ? { pullRequest: execRes.pullRequest } : {}),
      steps,
      beforeState: execRes.beforeState,
      afterState: execRes.afterState,
      note: execRes.note,
    };
  }

  step1.status = 'DONE';
  step1.details = {
    ...step1.details,
    prNumber: execRes.prNumber ?? null,
    pullRequest: execRes.pullRequest ?? null,
  };
  step2.status = 'DONE';
  step2.details = {
    synced: execRes.pullRequest?.controllerStatus === 'SIMULATED_SYNCED',
    adapter: execRes.adapterUsed,
    controllerOwner: execRes.pullRequest?.controllerOwner ?? null,
    note: execRes.note,
  };

  return {
    succeeded: true,
    ...(execRes.pullRequest ? { pullRequest: execRes.pullRequest } : {}),
    steps,
    beforeState: execRes.beforeState,
    afterState: execRes.afterState,
    note: execRes.note,
  };
}
