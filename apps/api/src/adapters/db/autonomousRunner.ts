import crypto from 'node:crypto';
import { runRemediationSaga } from '../../core/remediate/sagaOrchestrator.js';
import { IncidentStatus } from '../../core/types.js';
import { GitPullRequestAdapter, SimulatedClusterAdapter } from '../remediation/adapters.js';
import { persistGitOpsPullRequest, PostgresAuditStore, pool } from './postgres.js';

const audit = new PostgresAuditStore();

export async function executeBoundedL3IfEligible(incidentId: string): Promise<{
  executed: boolean;
  reason: string;
  nextStatus?: IncidentStatus;
}> {
  const settingsRes = await pool.query<{ key: string; value_json: unknown }>(
    `SELECT key, value_json FROM platform_settings WHERE key IN ('adapters','agent_control')`
  );
  const settingsMap = new Map(settingsRes.rows.map((r) => [r.key, r.value_json]));
  const agentCtrl = (settingsMap.get('agent_control') as { kill_switch?: boolean; max_actions_per_hour?: number } | undefined) ?? {};
  const adapters = (settingsMap.get('adapters') as { remediation?: string } | undefined) ?? {};

  if (agentCtrl.kill_switch) {
    return { executed: false, reason: 'Global kill switch is active (L0).' };
  }

  const [incRes, planRes] = await Promise.all([
    pool.query<{
      id: string;
      status: IncidentStatus;
      autonomy: string;
      context_json?: Record<string, unknown>;
    }>(
      `SELECT i.id, i.status, i.autonomy, sr.context_json
       FROM incidents i JOIN scenario_runs sr ON sr.id = i.run_id
       WHERE i.id = $1`,
      [incidentId]
    ),
    pool.query<{
      id: string;
      ladder_level: string;
      requires_approval: boolean;
      safety_checks: Array<{ guardName: string; passed: boolean; blocking: boolean; reason: string }>;
      reversibility: { target?: string; arguments?: Record<string, unknown> } | null;
    }>(
      `SELECT id, ladder_level, requires_approval, safety_checks, reversibility FROM remediation_plans WHERE incident_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [incidentId]
    ),
  ]);

  const inc = incRes.rows[0];
  const plan = planRes.rows[0];
  if (!inc || !plan) {
    return { executed: false, reason: 'Incident or plan not found.' };
  }
  if (inc.autonomy !== 'L3') {
    return { executed: false, reason: `Autonomy is ${inc.autonomy}, not L3.` };
  }
  if (!['PLANNING', 'AWAITING_APPROVAL', 'ATTRIBUTED'].includes(inc.status)) {
    return { executed: false, reason: `Incident status ${inc.status} is not eligible for L3 auto-execution.` };
  }
  const policyBlocking = (plan.safety_checks ?? []).filter(
    (s) => !s.passed && s.blocking && s.guardName !== 'autonomy_level_guard'
  );
  if (policyBlocking.length > 0) {
    return {
      executed: false,
      reason: `Safety Chain blocked L3 auto-execution: ${policyBlocking.map((g) => g.guardName).join(', ')}`,
    };
  }

  // Enforce max_actions_per_hour budget
  const maxPerHour = agentCtrl.max_actions_per_hour ?? 3;
  const recentRes = await pool.query<{ cnt: string }>(
    `SELECT count(*) AS cnt FROM remediation_actions WHERE executed_by = 'auto-agent' AND executed_at >= now() - interval '1 hour'`
  );
  if (Number(recentRes.rows[0]?.cnt ?? 0) >= maxPerHour) {
    return { executed: false, reason: `Hourly auto-agent budget exhausted (${maxPerHour}/hr).` };
  }

  const idemKey = `auto-l3-${incidentId}-${plan.id}`;
  const existing = await pool.query(`SELECT 1 FROM idempotency_keys WHERE idempotency_key = $1`, [idemKey]);
  if (existing.rows.length > 0) {
    return { executed: false, reason: 'L3 action already executed for this plan.' };
  }

  const target = plan.reversibility?.target ?? 'DestinationRule/ledger-service';
  const args = plan.reversibility?.arguments ?? {};
  const remAdapter = adapters.remediation === 'git_pr' ? new GitPullRequestAdapter() : new SimulatedClusterAdapter();
  const remAttempt = inc.context_json?.remediation_attempt as
    | { prior_revision_healthy?: boolean; applied_value?: string; note?: string }
    | undefined;
  const priorAttemptFailed = Boolean(
    remAttempt?.prior_revision_healthy === false ||
      remAttempt?.applied_value === '0' ||
      /broken/i.test(String(remAttempt?.note ?? ''))
  );

  const actionId = `ACT-L3-${Date.now().toString().slice(-6)}`;
  const client = await pool.connect();
  let nextStatus: IncidentStatus = 'VERIFYING';
  let sagaRes: Awaited<ReturnType<typeof runRemediationSaga>>;

  try {
    await client.query('BEGIN');
    sagaRes = await runRemediationSaga({
      req: {
        incidentId,
        planId: plan.id,
        actionId,
        actionType: plan.ladder_level,
        target,
        arguments: args,
        dryRun: false,
        idempotencyKey: idemKey,
      },
      remediationPort: remAdapter,
      priorAttemptFailed,
    });

    await client.query(
      `INSERT INTO remediation_actions (id, plan_id, incident_id, action_type, target, arguments, idempotency_key, status, before_state, after_state, executed_by, executed_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'auto-agent',now())`,
      [
        actionId,
        plan.id,
        incidentId,
        plan.ladder_level,
        target,
        JSON.stringify(args),
        idemKey,
        sagaRes.needsReview ? 'NEEDS_REVIEW' : sagaRes.succeeded ? 'SUCCEEDED' : 'FAILED',
        JSON.stringify(sagaRes.beforeState),
        JSON.stringify(sagaRes.afterState),
      ]
    );
    if (sagaRes.pullRequest) {
      await persistGitOpsPullRequest(sagaRes.pullRequest, actionId, incidentId, client);
    }

    for (const st of sagaRes.steps) {
      await client.query(
        `INSERT INTO saga_steps (action_id, step_order, step_name, status, compensation_cmd, details)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [actionId, st.stepOrder, st.stepName, st.status, st.compensationCmd, JSON.stringify(st.details)]
      );
    }

    nextStatus = sagaRes.needsReview ? 'NEEDS_REVIEW' : sagaRes.succeeded ? 'VERIFYING' : 'ESCALATED';
    await client.query(`UPDATE incidents SET status=$1, updated_at=now() WHERE id=$2`, [nextStatus, incidentId]);

    await client.query(
      `INSERT INTO transactional_outbox (aggregate_type, aggregate_id, event_type, payload, status)
       VALUES ('remediation_action', $1, $2, $3, 'PENDING')`,
      [
        actionId,
        sagaRes.needsReview ? 'l3_auto_needs_review_notify' : sagaRes.succeeded ? 'l3_auto_executed_notify' : 'l3_auto_escalated_notify',
        JSON.stringify({ incidentId, actionId, nextStatus, pullRequest: sagaRes.pullRequest ?? null }),
      ]
    );

    const reqHash = crypto.createHash('sha256').update(idemKey).digest('hex');
    await client.query(
      `INSERT INTO idempotency_keys (idempotency_key, incident_id, action_id, request_hash, response_status, response_body)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [
        idemKey,
        incidentId,
        actionId,
        reqHash,
        sagaRes.needsReview ? 409 : sagaRes.succeeded ? 200 : 502,
        JSON.stringify({
          ok: sagaRes.succeeded,
          incidentId,
          actionId,
          nextIncidentStatus: nextStatus,
          autonomousL3: true,
          ...(sagaRes.pullRequest ? { pullRequest: sagaRes.pullRequest } : {}),
        }),
      ]
    );

    await audit.appendHistory(
      {
        entityType: 'action',
        entityId: incidentId,
        eventType: sagaRes.needsReview ? 'action_requires_review' : sagaRes.succeeded ? 'action_executed' : 'incident_escalated',
        actor: 'auto-agent',
        actorRole: 'agent',
        beforeValues: sagaRes.beforeState,
        afterValues: sagaRes.afterState,
        note: `L3 sandbox execution: ${sagaRes.note}`,
      },
      client
    );

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }

  // The simulator cannot observe live telemetry, so recovery must be verified by an operator.
  if (nextStatus === 'VERIFYING') {
    await audit.appendHistory({
      entityType: 'incident',
      entityId: incidentId,
      eventType: 'verification_pending',
      actor: 'auto-agent',
      actorRole: 'agent',
      note: 'Sandbox action completed. No live telemetry check was performed; operator verification is required.',
    });
  }

  return {
    executed: !sagaRes.needsReview,
    reason: sagaRes.needsReview
      ? 'L3 action requires human review; no mapped GitOps action was applied.'
      : nextStatus === 'VERIFYING'
        ? 'L3 sandbox action completed; operator verification is required.'
        : 'L3 sandbox action failed and the incident was escalated.',
    nextStatus,
  };
}
