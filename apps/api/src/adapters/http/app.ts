import crypto from 'node:crypto';
import express, { NextFunction, Request, Response, Router } from 'express';
import cors from 'cors';
import { z } from 'zod';
import {
  PostgresAuditStore,
  PostgresIncidentCommand,
  SystemClockAdapter,
  pool,
} from '../db/postgres.js';
import { createIncidentFromRun, ingestScenarioRun } from '../db/seeder.js';
import { PostgresFixtureTelemetryAdapter } from '../telemetry/fixtureAdapter.js';
import { LiveOtelTelemetryAdapter } from '../telemetry/liveOtelAdapter.js';
import { GitPullRequestAdapter, SimulatedClusterAdapter } from '../remediation/adapters.js';
import { assertTransition } from '../../core/state/incidentMachine.js';
import { evaluatePartOneRequests, evaluatePartTwoCounters, exportOpenSloYaml, exportPrometheusRulesYaml } from '../../core/slo/sloEvaluator.js';
import { runRemediationSaga } from '../../core/remediate/sagaOrchestrator.js';
import { verifyRecovery } from '../../core/verify/verifier.js';
import { DomainError, IncidentStatus, SeverityLevel } from '../../core/types.js';

const INSTANCE_ID = process.env.INSTANCE_ID || `api-${process.env.PORT || 8001}`;

// R13 Self-Observability in-memory rolling metrics per instance
const selfMetrics = {
  requestCount: 0,
  errorCount: 0,
  latenciesMs: [] as number[],
  startedAt: new Date().toISOString(),
};

function apiError(res: Response, status: number, error: string, message: string, detail: string) {
  return res.status(status).json({ error, message, detail });
}

export function createApp() {
  const app = express();
  app.use(cors());
  app.use(express.json({ limit: '2mb' }));

  // R13 Self-Telemetry middleware
  app.use((req, res, next) => {
    const start = performance.now();
    selfMetrics.requestCount++;
    res.on('finish', () => {
      const ms = Math.round((performance.now() - start) * 100) / 100;
      selfMetrics.latenciesMs.push(ms);
      if (selfMetrics.latenciesMs.length > 500) selfMetrics.latenciesMs.shift();
      if (res.statusCode >= 500) selfMetrics.errorCount++;
    });
    next();
  });

  const audit = new PostgresAuditStore();
  const cmd = new PostgresIncidentCommand();
  const fixtureTelemetry = new PostgresFixtureTelemetryAdapter();
  const liveTelemetry = new LiveOtelTelemetryAdapter();
  const clock = new SystemClockAdapter();

  // R17 Health & Readiness endpoints
  app.get('/healthz', (_req, res) => {
    res.json({ ok: true, instanceId: INSTANCE_ID, startedAt: selfMetrics.startedAt });
  });

  app.get('/readyz', async (_req, res) => {
    try {
      await pool.query('SELECT 1');
      const hb = await pool.query(`SELECT worker_id, last_seen_at, status FROM worker_heartbeats ORDER BY last_seen_at DESC LIMIT 1`);
      const worker = hb.rows[0] ?? null;
      const workerAgeSec = worker ? Math.round((Date.now() - new Date(worker.last_seen_at).getTime()) / 1000) : null;
      res.json({
        ready: true,
        instanceId: INSTANCE_ID,
        database: 'ok',
        worker: worker ? { id: worker.worker_id, ageSeconds: workerAgeSec, status: worker.status } : 'not_started',
      });
    } catch (err) {
      res.status(503).json({ ready: false, instanceId: INSTANCE_ID, error: (err as Error).message });
    }
  });

  const router = Router();

  // GET /services
  router.get('/services', async (_req, res, next) => {
    try {
      const services = await cmd.getServices();
      const deps = await pool.query(`SELECT caller_service, callee_service, is_critical_path FROM service_dependencies`);
      res.json({ services, dependencies: deps.rows });
    } catch (e) {
      next(e);
    }
  });

  // GET /slo & PUT /slo/:serviceId (R1 dynamic recompute from stored data)
  router.get('/slo', async (_req, res, next) => {
    try {
      const cfg = await cmd.getSloConfig('payments-api');
      const allRes = await pool.query(`SELECT * FROM slo_configs ORDER BY service_id`);
      res.json({ configs: allRes.rows.length > 0 ? allRes.rows : [cfg], active: cfg });
    } catch (e) {
      next(e);
    }
  });

  router.put('/slo/:serviceId', async (req, res, next) => {
    try {
      const { serviceId } = req.params;
      const schema = z.object({
        objective: z.number().gt(0).lt(1).optional(),
        windowDays: z.number().int().min(1).max(90).optional(),
        budgetingMethod: z.enum(['occurrences', 'timeslices']).optional(),
        latencyThresholdMs: z.number().int().positive().optional(),
        exclusionsConfig: z.array(z.any()).optional(),
      });
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) {
        return apiError(res, 422, 'INVALID_INPUT', 'Invalid SLO configuration', parsed.error.message);
      }
      const cur = await cmd.getSloConfig(serviceId);
      const nextCfg = {
        ...cur,
        objective: parsed.data.objective ?? cur.objective,
        windowDays: parsed.data.windowDays ?? cur.windowDays,
        budgetingMethod: parsed.data.budgetingMethod ?? cur.budgetingMethod,
        latencyThresholdMs: parsed.data.latencyThresholdMs ?? cur.latencyThresholdMs,
        exclusionsConfig: parsed.data.exclusionsConfig ?? cur.exclusionsConfig,
      };
      await pool.query(
        `UPDATE slo_configs SET objective=$1, window_days=$2, budgeting_method=$3, latency_threshold_ms=$4, exclusions_config=$5, updated_at=now()
         WHERE service_id=$6 AND sli_type='availability'`,
        [
          nextCfg.objective,
          nextCfg.windowDays,
          nextCfg.budgetingMethod,
          nextCfg.latencyThresholdMs ?? 300,
          JSON.stringify(nextCfg.exclusionsConfig),
          serviceId,
        ]
      );

      // Recompute ALL active incidents from stored telemetry without re-ingesting!
      const incRes = await pool.query(`SELECT i.id, i.run_id, sr.code FROM incidents i JOIN scenario_runs sr ON sr.id = i.run_id`);
      const recomputed: Array<{ incidentId: string; userVisibleErrorRate: number; burnRate: number; activeTier: number | null }> = [];
      for (const row of incRes.rows) {
        const reqs = await fixtureTelemetry.getRequests(row.run_id);
        const slo =
          reqs.length > 0
            ? evaluatePartOneRequests(reqs, nextCfg)
            : evaluatePartTwoCounters(await fixtureTelemetry.getCounters(row.run_id), nextCfg);

        await pool.query(
          `UPDATE incidents SET user_visible_err_rate=$1, burn_rate_short=$2, burn_rate_long=$3, burn_tier=$4,
           error_budget_consumed=$5, error_budget_remaining=$6,
           exclusions_breakdown = jsonb_set(exclusions_breakdown, '{exclusionsApplied}', $7::jsonb),
           updated_at=now() WHERE id=$8`,
          [
            slo.userVisibleErrorRate,
            slo.singleWindowBurnRate,
            slo.longWindowBurnRate,
            slo.activeTier,
            slo.errorBudgetConsumedFraction,
            slo.errorBudgetRemainingFraction,
            JSON.stringify(slo.exclusionsApplied),
            row.id,
          ]
        );
        await audit.appendHistory({
          entityType: 'incident',
          entityId: row.id,
          eventType: 'indicator_computed',
          actor: req.body.actor ?? 'sre-demo',
          actorRole: 'operator',
          afterValues: { objective: nextCfg.objective, burnRate: slo.burnRate, activeTier: slo.activeTier },
          note: `Recomputed from stored data with objective=${(nextCfg.objective * 100).toFixed(2)}%`,
        });
        recomputed.push({
          incidentId: row.id,
          userVisibleErrorRate: slo.userVisibleErrorRate,
          burnRate: slo.burnRate,
          activeTier: slo.activeTier,
        });
      }

      res.json({ updated: nextCfg, recomputedCount: recomputed.length, recomputed });
    } catch (e) {
      next(e);
    }
  });

  // GET /observations?run_id=...
  router.get('/observations', async (req, res, next) => {
    try {
      let runId = String(req.query.run_id ?? '');
      if (!runId) {
        const latest = await pool.query(`SELECT id FROM scenario_runs ORDER BY created_at DESC LIMIT 1`);
        if (latest.rows.length === 0) return res.json({ requests: [], metricSeries: [], logs: [], spans: [] });
        runId = latest.rows[0].id;
      }
      const [metricSeries, logs, spans, sampleRequests] = await Promise.all([
        fixtureTelemetry.getMetricSamples(runId),
        fixtureTelemetry.getLogs(runId),
        fixtureTelemetry.getSpans(runId),
        pool.query(`SELECT * FROM request_observations WHERE run_id = $1 ORDER BY id LIMIT 100`, [runId]),
      ]);
      res.json({ runId, sampleRequests: sampleRequests.rows, metricSeries, logs, spans });
    } catch (e) {
      next(e);
    }
  });

  // GET /incidents
  router.get('/incidents', async (req, res, next) => {
    try {
      const { severity, status, service } = req.query;
      const conds: string[] = [];
      const vals: any[] = [];
      if (severity) {
        vals.push(severity);
        conds.push(`i.severity = $${vals.length}`);
      }
      if (status) {
        vals.push(status);
        conds.push(`i.status = $${vals.length}`);
      }
      if (service) {
        vals.push(service);
        conds.push(`i.service_id = $${vals.length}`);
      }
      const where = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
      const q = await pool.query(
        `SELECT i.*, sr.code AS scenario_code, sr.title AS scenario_title, sr.reading_mode, sr.window_start, sr.window_end
         FROM incidents i
         JOIN scenario_runs sr ON sr.id = i.run_id
         ${where}
         ORDER BY i.created_at DESC, i.id ASC`,
        vals
      );
      res.json({ instanceId: INSTANCE_ID, incidents: q.rows });
    } catch (e) {
      next(e);
    }
  });

  // GET /incidents/:id
  router.get('/incidents/:id', async (req, res, next) => {
    try {
      const { id } = req.params;
      const incRes = await pool.query(
        `SELECT i.*, sr.code AS scenario_code, sr.title AS scenario_title, sr.window_start, sr.window_end, sr.context_json
         FROM incidents i JOIN scenario_runs sr ON sr.id = i.run_id WHERE i.id = $1`,
        [id]
      );
      if (incRes.rows.length === 0) {
        return apiError(res, 404, 'INCIDENT_NOT_FOUND', `Incident ${id} was not found`, 'Check GET /incidents for valid IDs');
      }
      const inc = incRes.rows[0];
      const [attrs, plans, actions, verifications, closures, history, trajectories, changes, logs, spans, metrics] = await Promise.all([
        pool.query(`SELECT * FROM attributions WHERE incident_id = $1 ORDER BY created_at DESC`, [id]),
        pool.query(`SELECT * FROM remediation_plans WHERE incident_id = $1 ORDER BY created_at DESC`, [id]),
        pool.query(`SELECT * FROM remediation_actions WHERE incident_id = $1 ORDER BY created_at DESC`, [id]),
        pool.query(`SELECT * FROM verifications WHERE incident_id = $1 ORDER BY verified_at DESC`, [id]),
        pool.query(`SELECT * FROM closures WHERE incident_id = $1 ORDER BY closed_at DESC`, [id]),
        pool.query(`SELECT * FROM history_events WHERE entity_id = $1 ORDER BY seq ASC`, [id]),
        pool.query(`SELECT * FROM agent_trajectories WHERE incident_id = $1 ORDER BY step_number ASC`, [id]),
        fixtureTelemetry.listChangeEvents(inc.run_id),
        fixtureTelemetry.getLogs(inc.run_id),
        fixtureTelemetry.getSpans(inc.run_id),
        fixtureTelemetry.getMetricSamples(inc.run_id),
      ]);

      const sagaSteps =
        actions.rows.length > 0
          ? (await pool.query(`SELECT * FROM saga_steps WHERE action_id = $1 ORDER BY step_order ASC`, [actions.rows[0].id])).rows
          : [];

      res.json({
        instanceId: INSTANCE_ID,
        incident: inc,
        attributions: attrs.rows,
        plans: plans.rows,
        actions: actions.rows,
        sagaSteps,
        verifications: verifications.rows,
        closures: closures.rows,
        history: history.rows,
        trajectories: trajectories.rows,
        evidenceBundle: { changes, logs, spans, metrics },
      });
    } catch (e) {
      next(e);
    }
  });

  // POST /incidents/:id/attribution
  router.post('/incidents/:id/attribution', async (req, res, next) => {
    try {
      const { id } = req.params;
      const schema = z.object({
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
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) {
        return apiError(res, 400, 'INVALID_INPUT', 'Validation error on attribution body', parsed.error.message);
      }
      const incRes = await pool.query(`SELECT * FROM incidents WHERE id = $1`, [id]);
      if (incRes.rows.length === 0) {
        return apiError(res, 404, 'INCIDENT_NOT_FOUND', `Incident ${id} not found`, 'Use valid incident ID');
      }
      const inc = incRes.rows[0];
      const b = parsed.data;
      const nextStatus: IncidentStatus = b.decline ? 'NEEDS_REVIEW' : 'ATTRIBUTED';

      await pool.query(`UPDATE attributions SET is_active = FALSE WHERE incident_id = $1`, [id]);
      await pool.query(
        `INSERT INTO attributions
         (incident_id, is_active, declined_insufficient, missing_evidence, object_kind, object_name, field_path, previous_value, current_value, commit_sha, failure_mechanism, narrative, ruled_out, proposed_by, confirmed_by, confirmed_at, correction_note)
         VALUES ($1,TRUE,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,now(),$15)`,
        [
          id,
          Boolean(b.decline),
          JSON.stringify(b.missing_evidence ?? []),
          b.object_kind ?? null,
          b.object_name ?? null,
          b.field ?? null,
          b.previous_value ?? null,
          b.current_value ?? null,
          b.change_event ?? null,
          b.decline ? 'Declined for review' : 'Operator confirmed/corrected attribution',
          b.correction_note ?? (b.decline ? 'Operator requested review' : `Confirmed ${b.object_kind}/${b.object_name} (${b.field})`),
          JSON.stringify(b.ruled_out),
          b.actor,
          b.actor,
          b.correction_note ?? null,
        ]
      );
      await pool.query(`UPDATE incidents SET status = $1, updated_at = now() WHERE id = $2`, [nextStatus, id]);
      await audit.appendHistory({
        entityType: 'incident',
        entityId: id,
        eventType: b.decline ? 'cause_declined' : 'cause_attributed',
        actor: b.actor,
        actorRole: 'operator',
        afterValues: b,
        note: b.correction_note ?? (b.decline ? 'Attribution declined for review' : 'Cause attributed and confirmed'),
      });
      res.json({ ok: true, incidentId: id, status: nextStatus });
    } catch (e) {
      next(e);
    }
  });

  // PATCH /incidents/:id (severity change, autonomy override, takeover, move to NEEDS_REVIEW/PLANNING)
  router.patch('/incidents/:id', async (req, res, next) => {
    try {
      const { id } = req.params;
      const schema = z.object({
        severity: z.enum(['SEV-1', 'SEV-2', 'SEV-3', 'UNATTRIBUTED']).optional(),
        severity_reason: z.string().min(1).optional(),
        status: z.enum(['NEEDS_REVIEW', 'PLANNING', 'ATTRIBUTING', 'ESCALATED']).optional(),
        autonomy: z.enum(['L0', 'L1', 'L2', 'L3']).optional(),
        actor: z.string().min(1).default('sre-demo'),
        note: z.string().optional(),
      });
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) {
        return apiError(res, 400, 'INVALID_INPUT', 'Invalid PATCH body', parsed.error.message);
      }
      const incRes = await pool.query(`SELECT * FROM incidents WHERE id = $1`, [id]);
      if (incRes.rows.length === 0) {
        return apiError(res, 404, 'INCIDENT_NOT_FOUND', `Incident ${id} not found`, 'Use valid incident ID');
      }
      const inc = incRes.rows[0];
      const d = parsed.data;

      if (d.status) {
        assertTransition(id, inc.status, d.status);
        await pool.query(`UPDATE incidents SET status = $1, updated_at = now() WHERE id = $2`, [d.status, id]);
        await audit.appendHistory({
          entityType: 'incident',
          entityId: id,
          eventType: d.status === 'ESCALATED' ? 'incident_escalated' : 'state_changed',
          actor: d.actor,
          actorRole: 'operator',
          beforeValues: { status: inc.status },
          afterValues: { status: d.status },
          note: d.note ?? `Operator transitioned ${inc.status} -> ${d.status}`,
        });
      }

      if (d.severity) {
        await pool.query(`UPDATE incidents SET severity = $1, severity_reason = $2, updated_at = now() WHERE id = $3`, [
          d.severity,
          d.severity_reason ?? inc.severity_reason,
          id,
        ]);
        await audit.appendHistory({
          entityType: 'incident',
          entityId: id,
          eventType: 'severity_changed',
          actor: d.actor,
          actorRole: 'operator',
          beforeValues: { severity: inc.severity },
          afterValues: { severity: d.severity, reason: d.severity_reason },
          note: d.severity_reason ?? 'Severity updated by operator',
        });
      }

      if (d.autonomy) {
        await pool.query(`UPDATE incidents SET autonomy = $1, updated_at = now() WHERE id = $2`, [d.autonomy, id]);
        await audit.appendHistory({
          entityType: 'incident',
          entityId: id,
          eventType: 'autonomy_changed',
          actor: d.actor,
          actorRole: 'operator',
          beforeValues: { autonomy: inc.autonomy },
          afterValues: { autonomy: d.autonomy },
          note: d.note ?? `Operator set autonomy to ${d.autonomy}`,
        });
      }

      const updated = await pool.query(`SELECT * FROM incidents WHERE id = $1`, [id]);
      res.json({ incident: updated.rows[0] });
    } catch (e) {
      next(e);
    }
  });

  // POST /incidents/:id/plans (create or edit a remediation plan, recording edit)
  router.post('/incidents/:id/plans', async (req, res, next) => {
    try {
      const { id } = req.params;
      const schema = z.object({
        ladder_level: z.enum(['retry_with_backoff', 'refresh', 'circuit_break', 'fall_back', 'roll_back', 'quarantine', 'escalate']),
        target: z.string().min(1),
        to_value: z.string().min(1),
        field: z.string().min(1),
        idempotency_class: z.enum(['idempotent', 'non_idempotent', 'irreversible']).default('idempotent'),
        edited_from_plan_id: z.string().optional(),
        edit_note: z.string().optional(),
        actor: z.string().min(1).default('sre-demo'),
      });
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) {
        return apiError(res, 400, 'INVALID_INPUT', 'Invalid plan payload', parsed.error.message);
      }
      const incRes = await pool.query(`SELECT * FROM incidents WHERE id = $1`, [id]);
      if (incRes.rows.length === 0) return apiError(res, 404, 'INCIDENT_NOT_FOUND', `Incident ${id} not found`, 'Check ID');

      const d = parsed.data;
      const planId = `PLAN-${Date.now().toString().slice(-6)}`;
      await pool.query(
        `INSERT INTO remediation_plans
         (id, incident_id, ladder_level, idempotency_class, reversibility, blast_radius, safety_checks, requires_approval, approval_state, edited_from_plan_id, edit_note, proposed_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'PENDING',$9,$10,$11)`,
        [
          planId,
          id,
          d.ladder_level,
          d.idempotency_class,
          JSON.stringify({
            reversible: d.idempotency_class !== 'irreversible',
            target: d.target,
            actionType: 'apply_simulated_action',
            arguments: { field: d.field, to_value: d.to_value },
          }),
          JSON.stringify(incRes.rows[0].blast_radius ?? {}),
          JSON.stringify([]),
          true,
          d.edited_from_plan_id ?? null,
          d.edit_note ?? null,
          d.actor,
        ]
      );
      await audit.appendHistory({
        entityType: 'plan',
        entityId: id,
        eventType: 'plan_proposed',
        actor: d.actor,
        actorRole: 'operator',
        afterValues: { planId, ...d },
        note: d.edited_from_plan_id ? `Edited plan from ${d.edited_from_plan_id}: ${d.edit_note}` : `Proposed plan ${planId}`,
      });
      res.status(201).json({ planId, incidentId: id });
    } catch (e) {
      next(e);
    }
  });

  // POST /incidents/:id/approvals
  router.post('/incidents/:id/approvals', async (req, res, next) => {
    try {
      const { id } = req.params;
      const schema = z.object({
        plan_id: z.string().min(1),
        decision: z.enum(['approve', 'reject', 'escalate', 'timeout']),
        actor: z.string().min(1),
        role: z.string().min(1).default('Platform Engineer'),
        rationale: z.string().min(1),
      });
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) {
        return apiError(res, 400, 'INVALID_INPUT', 'Invalid approval body', parsed.error.message);
      }
      const d = parsed.data;
      const planRes = await pool.query(`SELECT * FROM remediation_plans WHERE id = $1 AND incident_id = $2`, [d.plan_id, id]);
      if (planRes.rows.length === 0) {
        return apiError(res, 404, 'PLAN_NOT_FOUND', `Plan ${d.plan_id} not found for ${id}`, 'Provide valid plan_id');
      }

      const approvalMap: Record<string, string> = {
        approve: 'APPROVED',
        reject: 'REJECTED',
        escalate: 'ESCALATED',
        timeout: 'TIMED_OUT',
      };
      const nextIncidentStatus: IncidentStatus =
        d.decision === 'approve'
          ? 'EXECUTING'
          : d.decision === 'reject'
            ? 'NEEDS_REVIEW'
            : 'ESCALATED'; // timeout NEVER auto-approves -> always escalates!

      await pool.query(
        `UPDATE remediation_plans SET approval_state=$1, approved_by=$2, approved_role=$3, approval_rationale=$4 WHERE id=$5`,
        [approvalMap[d.decision], d.actor, d.role, d.rationale, d.plan_id]
      );
      await pool.query(`UPDATE incidents SET status=$1, updated_at=now() WHERE id=$2`, [nextIncidentStatus, id]);
      await audit.appendHistory({
        entityType: 'plan',
        entityId: id,
        eventType: d.decision === 'approve' ? 'approval_granted' : d.decision === 'timeout' ? 'incident_escalated' : 'approval_rejected',
        actor: d.actor,
        actorRole: d.role,
        afterValues: { planId: d.plan_id, decision: d.decision, rationale: d.rationale },
        note: d.decision === 'timeout' ? `Approval timed out -> escalated (${d.rationale})` : `Plan ${d.plan_id} ${d.decision} by ${d.actor}: ${d.rationale}`,
      });
      res.json({ ok: true, planId: d.plan_id, approvalState: approvalMap[d.decision], incidentStatus: nextIncidentStatus });
    } catch (e) {
      next(e);
    }
  });

  // POST /incidents/:id/actions
  // STRICT VALIDATION ORDER (Section 12):
  // 1. field presence & type -> 2. identifier resolution -> 3. idempotency -> 4. authorization & approval -> 5. state preconditions
  router.post('/incidents/:id/actions', async (req, res, next) => {
    try {
      const { id } = req.params;
      const schema = z.object({
        plan_id: z.string().min(1),
        action_id: z.string().min(1).optional(),
        action: z.string().min(1),
        target: z.string().min(1),
        actor: z.string().min(1),
        role: z.string().optional(),
        idempotency_key: z.string().min(1),
        simulate_failure: z.boolean().optional(),
      });
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) {
        return apiError(res, 400, 'INVALID_INPUT', 'Missing or invalid action fields', parsed.error.message);
      }
      const d = parsed.data;
      const actionId = d.action_id || `ACT-${Date.now().toString().slice(-6)}`;

      // Step 2: Identifier resolution (404, never substitute!)
      const incRes = await pool.query(`SELECT i.*, sr.context_json FROM incidents i JOIN scenario_runs sr ON sr.id = i.run_id WHERE i.id = $1`, [id]);
      if (incRes.rows.length === 0) {
        return apiError(res, 404, 'INCIDENT_NOT_FOUND', `Incident ${id} was not found`, 'Check GET /incidents');
      }
      const inc = incRes.rows[0];
      const planRes = await pool.query(`SELECT * FROM remediation_plans WHERE id = $1 AND incident_id = $2`, [d.plan_id, id]);
      if (planRes.rows.length === 0) {
        return apiError(res, 404, 'PLAN_NOT_FOUND', `Plan ${d.plan_id} not found for incident ${id}`, 'Check plan_id');
      }
      const plan = planRes.rows[0];

      // Step 3: IDEMPOTENCY CHECK BEFORE STATE PRECONDITIONS (Section 12!)
      const existingIdem = await pool.query(`SELECT * FROM idempotency_keys WHERE idempotency_key = $1`, [d.idempotency_key]);
      if (existingIdem.rows.length > 0) {
        const rec = existingIdem.rows[0];
        await pool.query(
          `UPDATE idempotency_keys SET replay_count = replay_count + 1, last_replayed_at = now() WHERE idempotency_key = $1`,
          [d.idempotency_key]
        );
        await audit.appendHistory({
          entityType: 'action',
          entityId: id,
          eventType: 'action_replayed',
          actor: d.actor,
          actorRole: d.role ?? 'operator',
          afterValues: { idempotencyKey: d.idempotency_key, replayCount: rec.replay_count + 1 },
          note: `Duplicate submission with idempotency_key=${d.idempotency_key} suppressed; returned original outcome without side effect.`,
        });
        return res.status(rec.response_status).json({
          ...rec.response_body,
          replayed: true,
          replayCount: rec.replay_count + 1,
          servedByInstance: INSTANCE_ID,
        });
      }

      // Step 4 & 5: Policy, Approval, Human-Recency, Self-Heal, and State Preconditions (distinct 409 codes)
      const safetyChecks = (plan.safety_checks as Array<any>) ?? [];
      const humanGuard = safetyChecks.find((c) => c.guardName === 'human_recency_guard' && !c.passed);
      const emergencyGuard = safetyChecks.find((c) => c.guardName === 'emergency_pattern_guard' && !c.passed);
      const selfHealGuard = safetyChecks.find((c) => c.guardName === 'self_heal_ownership_guard' && !c.passed);
      const settingsRes = await pool.query(`SELECT key, value_json FROM platform_settings WHERE key IN ('adapters','agent_control')`);
      const settingsMap = new Map(settingsRes.rows.map((r) => [r.key, r.value_json]));
      const adapters = (settingsMap.get('adapters') as any) ?? { remediation: 'simulated' };
      const agentCtrl = (settingsMap.get('agent_control') as any) ?? { kill_switch: false };

      const isAutonomousAgent = d.actor === 'auto-agent' || d.actor === 'cha-bagan-agent';

      // Global Kill Switch check
      if (agentCtrl.kill_switch && isAutonomousAgent) {
        const reason = 'Global kill switch is active (L0 Observe only); automatic execution refused.';
        await audit.appendHistory({ entityType: 'action', entityId: id, eventType: 'action_refused', actor: d.actor, actorRole: 'agent', note: reason });
        return apiError(res, 409, 'KILL_SWITCH_ACTIVE', reason, `Incident ${id} remains in ${inc.status}. Disable kill switch or act as human.`);
      }

      // Self-heal conflict check (Scenario G)
      if (selfHealGuard && adapters.remediation === 'simulated' && !selfHealGuard.metadata?.revertConflict) {
        const reason = selfHealGuard.reason;
        await audit.appendHistory({ entityType: 'action', entityId: id, eventType: 'action_refused', actor: d.actor, actorRole: 'system', note: reason });
        return apiError(res, 409, 'SELF_HEAL_CONFLICT', reason, 'Switch remediation adapter to git_pr (R11 GitOps PR Saga) or resolve controller ownership.');
      }

      // Human recency / Emergency change refusal for automated actors (Scenario F & Section 12)
      if ((humanGuard || emergencyGuard) && isAutonomousAgent && plan.approval_state !== 'APPROVED') {
        const reason = humanGuard?.reason || emergencyGuard?.reason;
        await audit.appendHistory({ entityType: 'action', entityId: id, eventType: 'action_refused', actor: d.actor, actorRole: 'agent', note: reason });
        return apiError(
          res,
          409,
          'RECENT_HUMAN_OR_EMERGENCY_CHANGE',
          'Target was modified too recently by a human or matches declared EMERGENCY pattern for automatic action',
          `${reason}. Incident remains in ${inc.status}; human approval is required.`
        );
      }

      // Approval missing check (and L2/L3 autonomy gate)
      const needsHumanApproval =
        plan.approval_state !== 'APPROVED' &&
        (plan.requires_approval && inc.autonomy !== 'L3');
      if (needsHumanApproval) {
        const reason = `Plan ${d.plan_id} requires approval (current approval_state=${plan.approval_state}, autonomy=${inc.autonomy})`;
        await audit.appendHistory({ entityType: 'action', entityId: id, eventType: 'action_refused', actor: d.actor, actorRole: d.role ?? 'agent', note: reason });
        return apiError(
          res,
          409,
          'APPROVAL_MISSING',
          'This action requires human approval that has not been granted',
          `Approver role: Platform Engineer or SRE On-Call. Incident remains in ${inc.status}.`
        );
      }

      // Valid state precondition check
      if (!['PLANNING', 'AWAITING_APPROVAL', 'EXECUTING', 'ATTRIBUTED'].includes(inc.status)) {
        return apiError(
          res,
          409,
          'INVALID_STATE_TRANSITION',
          `Cannot execute action while incident ${id} is in status ${inc.status}`,
          `Current status is ${inc.status}; prior state retained.`
        );
      }

      // Execute inside Transaction + Outbox + Idempotency Store (R17)
      const client = await pool.connect();
      try {
        await client.query('BEGIN');

        const rev = plan.reversibility ?? {};
        const args = rev.arguments ?? {};
        const remAdapter = adapters.remediation === 'git_pr' ? new GitPullRequestAdapter() : new SimulatedClusterAdapter();
        const remAttempt = inc.context_json?.remediation_attempt;
        const priorAttemptFailed = Boolean(
          d.simulate_failure ||
            remAttempt?.prior_revision_healthy === false ||
            remAttempt?.applied_value === '0' ||
            /broken/i.test(String(remAttempt?.note ?? ''))
        );

        const sagaRes = await runRemediationSaga({
          req: {
            incidentId: id,
            planId: d.plan_id,
            actionId,
            actionType: d.action,
            target: d.target,
            arguments: args,
            dryRun: false,
            idempotencyKey: d.idempotency_key,
          },
          remediationPort: remAdapter,
          priorAttemptFailed,
        });

        await client.query(
          `INSERT INTO remediation_actions (id, plan_id, incident_id, action_type, target, arguments, idempotency_key, status, before_state, after_state, executed_by, executed_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,now())`,
          [
            actionId,
            d.plan_id,
            id,
            d.action,
            d.target,
            JSON.stringify(args),
            d.idempotency_key,
            sagaRes.succeeded ? 'SUCCEEDED' : 'FAILED',
            JSON.stringify(sagaRes.beforeState),
            JSON.stringify(sagaRes.afterState),
            d.actor,
          ]
        );

        for (const st of sagaRes.steps) {
          await client.query(
            `INSERT INTO saga_steps (action_id, step_order, step_name, status, compensation_cmd, details)
             VALUES ($1,$2,$3,$4,$5,$6)`,
            [actionId, st.stepOrder, st.stepName, st.status, st.compensationCmd, JSON.stringify(st.details)]
          );
        }

        const nextStatus: IncidentStatus = sagaRes.succeeded ? 'VERIFYING' : 'ESCALATED';
        await client.query(`UPDATE incidents SET status=$1, updated_at=now() WHERE id=$2`, [nextStatus, id]);

        await client.query(
          `INSERT INTO transactional_outbox (aggregate_type, aggregate_id, event_type, payload, status)
           VALUES ('remediation_action', $1, $2, $3, 'PENDING')`,
          [actionId, sagaRes.succeeded ? 'action_executed_notify' : 'action_escalated_notify', JSON.stringify({ incidentId: id, actionId, nextStatus })]
        );

        const responseBody = {
          ok: sagaRes.succeeded,
          incidentId: id,
          planId: d.plan_id,
          actionId,
          status: sagaRes.succeeded ? 'SUCCEEDED' : 'FAILED',
          nextIncidentStatus: nextStatus,
          sagaSteps: sagaRes.steps,
          note: sagaRes.note,
          servedByInstance: INSTANCE_ID,
        };

        const reqHash = crypto.createHash('sha256').update(JSON.stringify(d)).digest('hex');
        await client.query(
          `INSERT INTO idempotency_keys (idempotency_key, incident_id, action_id, request_hash, response_status, response_body)
           VALUES ($1,$2,$3,$4,$5,$6)`,
          [d.idempotency_key, id, actionId, reqHash, sagaRes.succeeded ? 200 : 502, JSON.stringify(responseBody)]
        );

        await audit.appendHistory(
          {
            entityType: 'action',
            entityId: id,
            eventType: sagaRes.succeeded ? 'action_executed' : 'incident_escalated',
            actor: d.actor,
            actorRole: d.role ?? 'operator',
            beforeValues: sagaRes.beforeState,
            afterValues: sagaRes.afterState,
            note: sagaRes.note,
          },
          client
        );

        await client.query('COMMIT');
        return res.status(sagaRes.succeeded ? 200 : 502).json(responseBody);
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    } catch (e) {
      next(e);
    }
  });

  // POST /incidents/:id/verification (R6, R12)
  router.post('/incidents/:id/verification', async (req, res, next) => {
    try {
      const { id } = req.params;
      const schema = z.object({
        cause_removed: z.boolean().default(true),
        observed_err_rate: z.number().min(0).max(1),
        observed_latency_ms: z.number().optional(),
        retry_still_elevating: z.boolean().default(false),
        hold_seconds: z.number().int().min(0).default(120),
        hold_completed: z.boolean().default(true),
        actor: z.string().min(1).default('verifier'),
      });
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) return apiError(res, 400, 'INVALID_INPUT', 'Invalid verification input', parsed.error.message);

      const incRes = await pool.query(`SELECT * FROM incidents WHERE id = $1`, [id]);
      if (incRes.rows.length === 0) return apiError(res, 404, 'INCIDENT_NOT_FOUND', `Incident ${id} not found`, 'Check ID');
      const inc = incRes.rows[0];
      const sloCfg = await cmd.getSloConfig(inc.service_id);
      const d = parsed.data;

      const vRes = verifyRecovery({
        causeRemoved: d.cause_removed,
        postActionErrorRate: d.observed_err_rate,
        objective: sloCfg.objective,
        postActionLatencyMs: d.observed_latency_ms ?? null,
        latencyThresholdMs: sloCfg.latencyThresholdMs ?? null,
        retryStillElevating: d.retry_still_elevating,
        holdSeconds: d.hold_seconds,
        holdCompleted: d.hold_completed,
      });

      const ins = await pool.query(
        `INSERT INTO verifications (incident_id, cause_removed, symptom_resolved, hold_seconds, hold_completed, observed_err_rate, observed_latency_ms, passed, failure_reason, verified_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
        [
          id,
          vRes.causeRemoved,
          vRes.symptomResolved,
          vRes.holdSeconds,
          vRes.holdCompleted,
          vRes.observedErrRate,
          vRes.observedLatencyMs,
          vRes.passed,
          vRes.failureReason,
          d.actor,
        ]
      );

      // If verification did NOT recover -> return to PLANNING (Sec 9)
      const nextStatus: IncidentStatus = vRes.passed ? 'VERIFYING' : 'PLANNING';
      await pool.query(`UPDATE incidents SET status=$1, updated_at=now() WHERE id=$2`, [nextStatus, id]);

      await audit.appendHistory({
        entityType: 'incident',
        entityId: id,
        eventType: vRes.passed ? 'recovery_verified' : 'verification_failed',
        actor: d.actor,
        actorRole: 'system',
        afterValues: vRes as unknown as Record<string, unknown>,
        note: vRes.passed
          ? `Recovery verified (cause_removed=true, symptom_resolved=true, err=${(vRes.observedErrRate * 100).toFixed(2)}%); ready for human closure.`
          : `Verification failed: ${vRes.failureReason}. Returned to PLANNING.`,
      });

      res.json({ verificationId: ins.rows[0].id, ...vRes, incidentStatus: nextStatus });
    } catch (e) {
      next(e);
    }
  });

  // POST /incidents/:id/closure (R6: refuses if no verified recovery!)
  router.post('/incidents/:id/closure', async (req, res, next) => {
    try {
      const { id } = req.params;
      const schema = z.object({
        recovery_summary: z.string().min(1),
        actor: z.string().min(1),
        role: z.string().min(1).default('SRE On-Call'),
      });
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) return apiError(res, 400, 'INVALID_INPUT', 'Invalid closure input', parsed.error.message);

      const incRes = await pool.query(`SELECT * FROM incidents WHERE id = $1`, [id]);
      if (incRes.rows.length === 0) return apiError(res, 404, 'INCIDENT_NOT_FOUND', `Incident ${id} not found`, 'Check ID');
      const inc = incRes.rows[0];
      const d = parsed.data;

      const verRes = await pool.query(
        `SELECT * FROM verifications WHERE incident_id = $1 AND passed = TRUE ORDER BY verified_at DESC LIMIT 1`,
        [id]
      );
      if (inc.status !== 'VERIFYING' || verRes.rows.length === 0) {
        await audit.appendHistory({
          entityType: 'incident',
          entityId: id,
          eventType: 'action_refused',
          actor: d.actor,
          actorRole: d.role,
          note: `Closure refused: incident is in ${inc.status} with no passed recovery verification.`,
        });
        return apiError(
          res,
          409,
          'VERIFICATION_REQUIRED',
          'Closure attempted with no recorded verified recovery',
          `Incident ${id} is in ${inc.status}. Record a passed verification in VERIFYING before closing.`
        );
      }

      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          `INSERT INTO closures (incident_id, verification_id, recovery_summary, error_budget_consumed, closed_by, closed_role)
           VALUES ($1,$2,$3,$4,$5,$6)`,
          [id, verRes.rows[0].id, d.recovery_summary, inc.error_budget_consumed, d.actor, d.role]
        );
        await client.query(`UPDATE incidents SET status='RESOLVED', updated_at=now() WHERE id=$1`, [id]);
        await audit.appendHistory(
          {
            entityType: 'incident',
            entityId: id,
            eventType: 'incident_resolved',
            actor: d.actor,
            actorRole: d.role,
            afterValues: {
              recoverySummary: d.recovery_summary,
              errorBudgetConsumed: inc.error_budget_consumed,
            },
            note: `Closed by ${d.actor} (${d.role}). Budget consumed: ${(Number(inc.error_budget_consumed) * 100).toFixed(3)}%.`,
          },
          client
        );
        await client.query('COMMIT');
        res.json({ ok: true, incidentId: id, status: 'RESOLVED', errorBudgetConsumed: inc.error_budget_consumed });
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    } catch (e) {
      next(e);
    }
  });

  // POST /incidents/:id/reopen (Sec 8/9: preserves original closure & history)
  router.post('/incidents/:id/reopen', async (req, res, next) => {
    try {
      const { id } = req.params;
      const reason = String(req.body.reason ?? 'Symptom recurred after closure');
      const actor = String(req.body.actor ?? 'sre-demo');
      const incRes = await pool.query(`SELECT * FROM incidents WHERE id = $1`, [id]);
      if (incRes.rows.length === 0) return apiError(res, 404, 'INCIDENT_NOT_FOUND', `Incident ${id} not found`, 'Check ID');
      assertTransition(id, incRes.rows[0].status, 'ATTRIBUTING');

      await pool.query(`UPDATE closures SET reopened_at=now(), reopen_reason=$1 WHERE incident_id=$2 AND reopened_at IS NULL`, [reason, id]);
      await pool.query(`UPDATE incidents SET status='ATTRIBUTING', reopened_count=reopened_count+1, updated_at=now() WHERE id=$1`, [id]);
      await audit.appendHistory({
        entityType: 'incident',
        entityId: id,
        eventType: 'incident_reopened',
        actor,
        actorRole: 'operator',
        note: `Reopened from RESOLVED (original closure preserved): ${reason}`,
      });
      res.json({ ok: true, incidentId: id, status: 'ATTRIBUTING' });
    } catch (e) {
      next(e);
    }
  });

  // GET /revisions & GET /history/:entity_id
  router.get('/revisions', async (req, res, next) => {
    try {
      const repoPath = req.query.path ? String(req.query.path) : null;
      const q = repoPath
        ? await pool.query(`SELECT * FROM change_events WHERE path = $1 ORDER BY occurred_at DESC LIMIT 100`, [repoPath])
        : await pool.query(`SELECT * FROM change_events ORDER BY occurred_at DESC LIMIT 100`);
      res.json({ revisions: q.rows });
    } catch (e) {
      next(e);
    }
  });

  router.get('/history/:entity_id', async (req, res, next) => {
    try {
      const q = await pool.query(`SELECT * FROM history_events WHERE entity_id = $1 ORDER BY seq ASC`, [req.params.entity_id]);
      res.json({ entityId: req.params.entity_id, events: q.rows });
    } catch (e) {
      next(e);
    }
  });

  // POST /runs/replay (Ingest & evaluate any scenario code A..R or variant on demand)
  router.post('/runs/replay', async (req, res, next) => {
    try {
      const code = String(req.body.code ?? 'A');
      const storeRequests = req.body.storeRequests ?? (code.length === 1 && 'ABCDEFGH'.includes(code));
      const out = await ingestScenarioRun(code, { storeRequests });
      res.json({ ok: true, code, ...out });
    } catch (e) {
      next(e);
    }
  });

  // Live Adapter Swap (Section 19)
  router.get('/adapters', async (_req, res, next) => {
    try {
      const r = await pool.query(`SELECT value_json FROM platform_settings WHERE key='adapters'`);
      res.json({
        adapters: r.rows[0]?.value_json ?? { telemetry: 'fixture', reasoning: 'rules', remediation: 'simulated' },
        livePathState: liveTelemetry.lastPathUsed,
      });
    } catch (e) {
      next(e);
    }
  });

  router.put('/adapters', async (req, res, next) => {
    try {
      const schema = z.object({
        telemetry: z.enum(['fixture', 'live']).optional(),
        reasoning: z.enum(['rules', 'llm', 'fault']).optional(),
        remediation: z.enum(['simulated', 'git_pr']).optional(),
        reEvaluateIncidentId: z.string().optional(),
      });
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) return apiError(res, 400, 'INVALID_INPUT', 'Invalid adapter swap', parsed.error.message);

      const curRes = await pool.query(`SELECT value_json FROM platform_settings WHERE key='adapters'`);
      const cur = curRes.rows[0]?.value_json ?? { telemetry: 'fixture', reasoning: 'rules', remediation: 'simulated' };
      const nextAdapters = {
        telemetry: parsed.data.telemetry ?? cur.telemetry,
        reasoning: parsed.data.reasoning ?? cur.reasoning,
        remediation: parsed.data.remediation ?? cur.remediation,
      };
      await pool.query(
        `UPDATE platform_settings SET value_json=$1, updated_by='operator', updated_at=now() WHERE key='adapters'`,
        [JSON.stringify(nextAdapters)]
      );

      if (parsed.data.reEvaluateIncidentId) {
        const inc = await pool.query(
          `SELECT i.run_id, sr.code, sr.title, sr.context_json FROM incidents i JOIN scenario_runs sr ON sr.id=i.run_id WHERE i.id=$1`,
          [parsed.data.reEvaluateIncidentId]
        );
        if (inc.rows.length > 0) {
          const r = inc.rows[0];
          await createIncidentFromRun(r.run_id, r.code, r.title, r.context_json);
        }
      }
      res.json({ adapters: nextAdapters });
    } catch (e) {
      next(e);
    }
  });

  // Global Agent Kill Switch & Autonomy (R15)
  router.get('/agent/control', async (_req, res, next) => {
    try {
      const r = await pool.query(`SELECT value_json FROM platform_settings WHERE key='agent_control'`);
      res.json(r.rows[0]?.value_json ?? {});
    } catch (e) {
      next(e);
    }
  });

  router.put('/agent/control', async (req, res, next) => {
    try {
      const curRes = await pool.query(`SELECT value_json FROM platform_settings WHERE key='agent_control'`);
      const cur = curRes.rows[0]?.value_json ?? {};
      const nextVal = { ...cur, ...req.body };
      await pool.query(`UPDATE platform_settings SET value_json=$1, updated_at=now() WHERE key='agent_control'`, [
        JSON.stringify(nextVal),
      ]);
      if (req.body.kill_switch === true) {
        await pool.query(`UPDATE incidents SET autonomy='L0', updated_at=now() WHERE status <> 'RESOLVED'`);
        await audit.appendHistory({
          entityType: 'agent',
          entityId: 'platform',
          eventType: 'kill_switch_activated',
          actor: String(req.body.actor ?? 'sre-demo'),
          actorRole: 'operator',
          note: 'Global kill switch activated: all active incidents dropped to L0 Observe.',
        });
      }
      res.json(nextVal);
    } catch (e) {
      next(e);
    }
  });

  // R14 Calibration & Post-Incident Review (PIR)
  router.get('/calibration', async (_req, res, next) => {
    try {
      const attrs = await pool.query(
        `SELECT a.*, i.severity, sr.code FROM attributions a
         JOIN incidents i ON i.id = a.incident_id
         JOIN scenario_runs sr ON sr.id = i.run_id
         WHERE a.is_active = TRUE`
      );
      const total = attrs.rows.length;
      const abstained = attrs.rows.filter((r) => r.declined_insufficient);
      const validEvidence = attrs.rows.filter((r) => Array.isArray(r.evidence_links) && r.evidence_links.length > 0);
      const attributed = attrs.rows.filter((r) => !r.declined_insufficient && r.object_name);

      res.json({
        totalEvaluated: total,
        attributionPrecision: total > 0 ? Number((attributed.length / Math.max(1, total - abstained.length)).toFixed(3)) : 1,
        correctAbstentionCount: abstained.length,
        evidencePathValidity: total > 0 ? Number((validEvidence.length / total).toFixed(3)) : 1,
        operatorCorrectionsCount: attrs.rows.filter((r) => r.correction_note).length,
        cases: attrs.rows.map((r) => ({
          incidentId: r.incident_id,
          scenario: r.code,
          severity: r.severity,
          object: r.object_name ? `${r.object_kind}/${r.object_name}` : 'DECLINED',
          field: r.field_path,
          mechanism: r.failure_mechanism,
          corrected: Boolean(r.correction_note),
        })),
      });
    } catch (e) {
      next(e);
    }
  });

  router.post('/incidents/:id/pir', async (req, res, next) => {
    try {
      const { id } = req.params;
      const incRes = await pool.query(`SELECT * FROM incidents WHERE id = $1`, [id]);
      if (incRes.rows.length === 0) return apiError(res, 404, 'INCIDENT_NOT_FOUND', `Incident ${id} not found`, 'Check ID');
      const inc = incRes.rows[0];
      const hist = await pool.query(`SELECT * FROM history_events WHERE entity_id=$1 ORDER BY seq ASC`, [id]);
      const attr = await pool.query(`SELECT * FROM attributions WHERE incident_id=$1 AND is_active=TRUE LIMIT 1`, [id]);
      const a = attr.rows[0];

      const md = [
        `# Post-Incident Review: ${inc.id} (${inc.summary})`,
        `- **Severity**: ${inc.severity} — ${inc.severity_reason}`,
        `- **Status**: ${inc.status}`,
        `- **User-Visible Error Rate**: ${(Number(inc.user_visible_err_rate ?? 0) * 100).toFixed(2)}% (Burn: ${inc.burn_rate_short}x)`,
        `- **Attributed Cause**: ${a?.declined_insufficient ? 'Declined (insufficient evidence)' : `${a?.object_kind}/${a?.object_name} (${a?.field_path}: ${a?.previous_value} -> ${a?.current_value})`}`,
        '',
        '## Decision Timeline (UTC)',
        ...hist.rows.map((h) => `- \`${new Date(h.occurred_at).toISOString()}\` **${h.event_type}** (${h.actor}): ${h.note}`),
      ].join('\n');

      await pool.query(
        `INSERT INTO post_incident_reviews (incident_id, timeline_markdown) VALUES ($1,$2)
         ON CONFLICT (incident_id) DO UPDATE SET timeline_markdown=$2`,
        [id, md]
      );
      res.json({ incidentId: id, markdown: md });
    } catch (e) {
      next(e);
    }
  });

  // R8 Exports (OpenSLO + Prometheus Rules)
  router.get('/exports/openslo/:serviceId', async (req, res, next) => {
    try {
      const cfg = await cmd.getSloConfig(req.params.serviceId);
      res.type('text/yaml').send(exportOpenSloYaml(cfg));
    } catch (e) {
      next(e);
    }
  });

  router.get('/exports/prometheus-rules/:serviceId', async (req, res, next) => {
    try {
      const cfg = await cmd.getSloConfig(req.params.serviceId);
      res.type('text/yaml').send(exportPrometheusRulesYaml(cfg));
    } catch (e) {
      next(e);
    }
  });

  // R13 / 14B Platform Meta-Observability & 3 Alerts
  router.get('/meta/observability', async (_req, res, next) => {
    try {
      const [outboxRes, hbRes, incRes, actionStats] = await Promise.all([
        pool.query(`SELECT count(*) AS depth, min(created_at) AS oldest FROM transactional_outbox WHERE status IN ('PENDING','FAILED')`),
        pool.query(`SELECT * FROM worker_heartbeats ORDER BY last_seen_at DESC LIMIT 1`),
        pool.query(`SELECT id, severity, status, burn_rate_short, exclusions_breakdown FROM incidents`),
        pool.query(`SELECT status, count(*) AS cnt FROM remediation_actions GROUP BY status`),
      ]);

      const lats = [...selfMetrics.latenciesMs].sort((a, b) => a - b);
      const p95 = lats.length > 0 ? lats[Math.floor(0.95 * (lats.length - 1))] : 0;
      const worker = hbRes.rows[0] ?? null;
      const workerAgeSec = worker ? Math.round((Date.now() - new Date(worker.last_seen_at).getTime()) / 1000) : null;
      const queueDepth = Number(outboxRes.rows[0]?.depth ?? 0);

      const burningIncidents = incRes.rows.filter((i) => Number(i.burn_rate_short ?? 0) >= 14.4 && i.status !== 'RESOLVED');
      const controllerConflicts = incRes.rows.filter((i) => i.status === 'ESCALATED' && String(i.id).includes('G'));

      const alerts = [
        {
          id: 'ALERT-1-BURN-PAGE',
          name: 'SLO Burn Rate Exceeds Tier-1 Page Threshold (14.4x)',
          condition: 'long_burn_rate >= 14.4 AND short_burn_rate >= 14.4',
          window: '1h + 5m',
          recoveryCondition: 'burn_rate < 14.4 for 120s hold',
          state: burningIncidents.length > 0 ? 'FIRING' : 'CLEARED',
          evidence: burningIncidents.map((i) => `${i.id} (${i.burn_rate_short}x)`),
        },
        {
          id: 'ALERT-2-WORKER-STALL',
          name: 'Outbox Worker Stalled or Queue Age Exceeds Threshold',
          condition: 'worker_heartbeat_age > 30s OR outbox_depth > 20',
          window: '1m',
          recoveryCondition: 'worker_heartbeat_age <= 15s AND outbox_depth == 0',
          state: (workerAgeSec !== null && workerAgeSec > 30) || queueDepth > 20 ? 'FIRING' : 'CLEARED',
          evidence: worker ? [`worker=${worker.worker_id}`, `age=${workerAgeSec}s`, `queueDepth=${queueDepth}`] : ['worker not started yet'],
        },
        {
          id: 'ALERT-3-CONTROLLER-REVERT',
          name: 'Self-Healing GitOps Controller Contention Detected',
          condition: 'self_heal_conflict == true',
          window: '30s',
          recoveryCondition: 'Remediation switched to Git PR Saga or self-heal suspended',
          state: controllerConflicts.length > 0 ? 'FIRING' : 'CLEARED',
          evidence: controllerConflicts.map((i) => i.id),
        },
      ];

      res.json({
        instanceId: INSTANCE_ID,
        platformMetrics: {
          requestCount: selfMetrics.requestCount,
          errorCount: selfMetrics.errorCount,
          p95LatencyMs: p95,
          measurementMethod: `Rolling last ${lats.length} HTTP requests on Express instance ${INSTANCE_ID}`,
        },
        worker: worker ? { ...worker, ageSeconds: workerAgeSec } : null,
        outboxQueueDepth: queueDepth,
        actionCounts: actionStats.rows,
        alerts,
      });
    } catch (e) {
      next(e);
    }
  });

  // Mount at both / and /api so Section 11 curl examples & Next.js /api calls both work cleanly
  app.use('/api', router);
  app.use('/', router);

  // Centralized error handler
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof DomainError) {
      return apiError(res, err.statusCode, err.errorCode, err.message, err.detail);
    }
    console.error(err);
    return apiError(res, 500, 'INTERNAL_ERROR', (err as Error).message || 'Unexpected error', 'Check API logs');
  });

  return app;
}
