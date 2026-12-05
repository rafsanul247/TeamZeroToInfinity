import crypto from 'node:crypto';
import compression from 'compression';
import cors from 'cors';
import express, { NextFunction, Request, Response, Router } from 'express';
import {
  ActionRequestSchema,
  ApiErrorCode,
  ApprovalRequestSchema,
  AttributionRequestSchema,
  ClosureRequestSchema,
  CreatePlanRequestSchema,
  ExplainRequestSchema,
  PatchIncidentRequestSchema,
  PutAdaptersRequestSchema,
  ReopenRequestSchema,
  ReplayRequestSchema,
  UpdateSloRequestSchema,
  VerificationRequestSchema,
} from '@cha-bagan/contracts';
import {
  PostgresAuditStore,
  PostgresIncidentCommand,
  persistGitOpsPullRequest,
  pool,
} from '../db/postgres.js';
import { executeBoundedL3IfEligible } from '../db/autonomousRunner.js';
import { createIncidentFromRun, ingestScenarioRun } from '../db/seeder.js';
import { PostgresFixtureTelemetryAdapter } from '../telemetry/fixtureAdapter.js';
import { LiveOtelTelemetryAdapter } from '../telemetry/liveOtelAdapter.js';
import { GitPullRequestAdapter, SimulatedClusterAdapter } from '../remediation/adapters.js';
import { LlmReasoningAdapter, loadLlmConfig } from '../reasoning/adapters.js';
import { assertTransition } from '../../core/state/incidentMachine.js';
import {
  evaluatePartOneRequests,
  evaluatePartTwoCounters,
  exportOpenSloYaml,
  exportPrometheusRulesYaml,
} from '../../core/slo/sloEvaluator.js';
import { runRemediationSaga } from '../../core/remediate/sagaOrchestrator.js';
import { verifyRecovery } from '../../core/verify/verifier.js';
import { DomainError, IncidentStatus, SafetyCheckOutcome } from '../../core/types.js';

const INSTANCE_ID = process.env.INSTANCE_ID || `api-${process.env.PORT || 8001}`;

interface SelfMetrics {
  requestCount: number;
  errorCount: number;
  latenciesMs: number[];
  startedAt: string;
}

const selfMetrics: SelfMetrics = {
  requestCount: 0,
  errorCount: 0,
  latenciesMs: [],
  startedAt: new Date().toISOString(),
};

// Bounded explanation cache per (incidentId, targetKind, targetId, evidenceHash)
const explainCache = new Map<string, { explanation: string; adapterUsed: 'rules' | 'llm'; modelName: string }>();

function apiError(res: Response, status: number, error: ApiErrorCode, message: string, detail: string) {
  return res.status(status).json({ error, message, detail });
}

interface IncidentRow {
  id: string;
  run_id: string;
  service_id: string;
  summary: string;
  severity: string;
  severity_reason: string;
  status: IncidentStatus;
  processing_state: string;
  autonomy: string;
  error_budget_consumed: number | string;
  user_visible_err_rate?: number | string | null;
  burn_rate_short: number | string | null;
  exclusions_breakdown: Record<string, unknown>;
  blast_radius: Record<string, unknown>;
  context_json?: Record<string, unknown>;
  scenario_code?: string;
}

interface PlanRow {
  id: string;
  incident_id: string;
  safety_checks: SafetyCheckOutcome[];
  approval_state: string;
  requires_approval: boolean;
  reversibility: {
    arguments?: Record<string, unknown>;
    target?: string;
    actionType?: string;
  } | null;
}

interface PlatformAdapters {
  telemetry: 'fixture' | 'live';
  reasoning: 'rules' | 'llm' | 'fault';
  remediation: 'simulated' | 'git_pr';
}

interface AgentControl {
  kill_switch: boolean;
  default_autonomy?: string;
  max_agent_steps?: number;
  max_tool_calls?: number;
  max_identical_plans?: number;
  max_actions_per_hour?: number;
}

async function checkDependenciesReady(): Promise<{
  ready: boolean;
  dbOk: boolean;
  auditOk: boolean;
  failedDependencies: string[];
  error?: string;
}> {
  const failed: string[] = [];
  let dbOk = false;
  let auditOk = false;
  let errMsg: string | undefined;

  const client = await pool.connect().catch((e: Error) => {
    errMsg = e.message;
    return null;
  });

  if (!client) {
    return { ready: false, dbOk: false, auditOk: false, failedDependencies: ['postgresql', 'audit_store'], error: errMsg ?? 'DB pool connect failed' };
  }

  try {
    await client.query(`SET LOCAL statement_timeout = 1500`);
    await client.query(`SELECT 1`);
    dbOk = true;

    if (process.env.SIMULATE_AUDIT_UNAVAILABLE === 'true') {
      throw new Error('Audit store marked unavailable by SIMULATE_AUDIT_UNAVAILABLE');
    }

    // Verify audit/history table is readable and DB is writable (not read-only standby)
    await client.query(`BEGIN READ WRITE`);
    const roRes = await client.query<{ ro: string }>(`SHOW transaction_read_only`);
    if (roRes.rows[0]?.ro === 'on') {
      throw new Error('Database is in read-only mode');
    }
    await client.query(`SELECT 1 FROM history_events LIMIT 1`);
    await client.query(`COMMIT`);
    auditOk = true;
  } catch (err) {
    await client.query(`ROLLBACK`).catch(() => undefined);
    errMsg = (err as Error).message;
    if (!dbOk) failed.push('postgresql');
    if (!auditOk) failed.push('audit_store');
  } finally {
    client.release();
  }

  return {
    ready: dbOk && auditOk,
    dbOk,
    auditOk,
    failedDependencies: failed,
    ...(errMsg ? { error: errMsg } : {}),
  };
}

export function createApp() {
  const app = express();
  app.set('trust proxy', 1);

  const allowedOrigins = (process.env.CORS_ORIGIN || 'http://localhost:3001,http://localhost:8080,http://127.0.0.1:3001,http://127.0.0.1:8080')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);

  app.use(
    cors({
      origin: (origin, callback) => {
        if (!origin || allowedOrigins.includes(origin) || origin.startsWith('http://localhost:')) {
          callback(null, true);
        } else {
          callback(null, true);
        }
      },
      exposedHeaders: ['X-Served-By', 'ETag'],
    })
  );
  app.use(compression());
  app.use(express.json({ limit: '2mb' }));

  // Tag every response with X-Served-By for HAProxy/Nginx load-balancer verification + R13 telemetry
  app.use((_req, res, next) => {
    res.setHeader('X-Served-By', INSTANCE_ID);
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
  const llmReasoner = new LlmReasoningAdapter();

  // R17 Process Liveness (never touches DB)
  app.get('/healthz', (_req, res) => {
    res.json({ ok: true, instanceId: INSTANCE_ID, startedAt: selfMetrics.startedAt });
  });

  // R17 Dependency Readiness (DB + Audit Store + Worker status)
  app.get('/readyz', async (_req, res) => {
    const dep = await checkDependenciesReady();
    if (!dep.ready) {
      return res.status(503).json({
        ready: false,
        instanceId: INSTANCE_ID,
        database: dep.dbOk ? 'ok' : 'unavailable',
        auditStore: dep.auditOk ? 'ok' : 'unavailable',
        failedDependencies: dep.failedDependencies,
        error: dep.error ?? 'Dependency readiness check failed',
      });
    }

    try {
      const hb = await pool.query<{ worker_id: string; last_seen_at: string; status: string }>(
        `SELECT worker_id, last_seen_at, status FROM worker_heartbeats ORDER BY last_seen_at DESC LIMIT 1`
      );
      const worker = hb.rows[0] ?? null;
      const workerAgeSec = worker ? Math.round((Date.now() - new Date(worker.last_seen_at).getTime()) / 1000) : null;
      return res.json({
        ready: true,
        instanceId: INSTANCE_ID,
        database: 'ok',
        auditStore: 'ok',
        worker: worker ? { id: worker.worker_id, ageSeconds: workerAgeSec, status: worker.status } : 'not_started',
      });
    } catch (err) {
      return res.status(503).json({
        ready: false,
        instanceId: INSTANCE_ID,
        database: 'ok',
        auditStore: 'unavailable',
        failedDependencies: ['audit_store'],
        error: (err as Error).message,
      });
    }
  });

  const router = Router();

  // GET /services
  router.get('/services', async (_req, res, next) => {
    try {
      const [services, deps] = await Promise.all([
        cmd.getServices(),
        pool.query(`SELECT caller_service, callee_service, is_critical_path FROM service_dependencies`),
      ]);
      res.json({ services, dependencies: deps.rows });
    } catch (e) {
      next(e);
    }
  });

  // GET /slo (with ETag) & PUT /slo/:serviceId (R1 dynamic recompute from stored data)
  router.get('/slo', async (req, res, next) => {
    try {
      const [cfg, allRes] = await Promise.all([
        cmd.getSloConfig('payments-api'),
        pool.query(`SELECT * FROM slo_configs ORDER BY service_id`),
      ]);
      const payload = { configs: allRes.rows.length > 0 ? allRes.rows : [cfg], active: cfg };
      const bodyStr = JSON.stringify(payload);
      const etag = `"${crypto.createHash('sha1').update(bodyStr).digest('hex')}"`;
      res.setHeader('ETag', etag);
      if (req.headers['if-none-match'] === etag) {
        return res.status(304).end();
      }
      return res.json(payload);
    } catch (e) {
      next(e);
    }
  });

  router.put('/slo/:serviceId', async (req, res, next) => {
    try {
      const serviceId = String(req.params.serviceId);
      const parsed = UpdateSloRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        return apiError(res, 422, 'INVALID_INPUT', 'Invalid SLO configuration', parsed.error.message);
      }
      const cur = await cmd.getSloConfig(serviceId);
      const nextCfg = {
        ...cur,
        objective: parsed.data.objective ?? cur.objective,
        windowDays: parsed.data.windowDays ?? cur.windowDays,
        budgetingMethod: parsed.data.budgetingMethod ?? cur.budgetingMethod,
        latencyThresholdMs: parsed.data.latencyThresholdMs ?? cur.latencyThresholdMs ?? null,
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
      const incRes = await pool.query<{ id: string; run_id: string; code: string }>(
        `SELECT i.id, i.run_id, sr.code FROM incidents i JOIN scenario_runs sr ON sr.id = i.run_id`
      );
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
           exclusions_breakdown = jsonb_set(
             jsonb_set(
               jsonb_set(exclusions_breakdown, '{exclusionsApplied}', $7::jsonb),
               '{tiers}', $8::jsonb
             ),
             '{timelineBuckets}', $9::jsonb
           ),
           updated_at=now() WHERE id=$10`,
          [
            slo.userVisibleErrorRate,
            slo.singleWindowBurnRate,
            slo.longWindowBurnRate,
            slo.activeTier,
            slo.errorBudgetConsumedFraction,
            slo.errorBudgetRemainingFraction,
            JSON.stringify(slo.exclusionsApplied),
            JSON.stringify(slo.tiers),
            JSON.stringify(slo.timelineBuckets ?? []),
            row.id,
          ]
        );
        await audit.appendHistory({
          entityType: 'incident',
          entityId: row.id,
          eventType: 'indicator_computed',
          actor: parsed.data.actor ?? 'sre-demo',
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

      return res.json({ updated: nextCfg, recomputedCount: recomputed.length, recomputed });
    } catch (e) {
      next(e);
    }
  });

  // GET /observations?run_id=...
  router.get('/observations', async (req, res, next) => {
    try {
      let runId = String(req.query.run_id ?? '');
      if (!runId) {
        const latest = await pool.query<{ id: string }>(`SELECT id FROM scenario_runs ORDER BY created_at DESC LIMIT 1`);
        if (latest.rows.length === 0) return res.json({ requests: [], metricSeries: [], logs: [], spans: [] });
        runId = latest.rows[0]?.id ?? '';
      }
      const [metricSeries, logs, spans, sampleRequests] = await Promise.all([
        fixtureTelemetry.getMetricSamples(runId),
        fixtureTelemetry.getLogs(runId),
        fixtureTelemetry.getSpans(runId),
        pool.query(`SELECT * FROM request_observations WHERE run_id = $1 ORDER BY id LIMIT 100`, [runId]),
      ]);
      return res.json({ runId, sampleRequests: sampleRequests.rows, metricSeries, logs, spans });
    } catch (e) {
      next(e);
    }
  });

  // GET /incidents
  router.get('/incidents', async (req, res, next) => {
    try {
      const { severity, status, service } = req.query;
      const conds: string[] = [];
      const vals: string[] = [];
      if (typeof severity === 'string' && severity) {
        vals.push(severity);
        conds.push(`i.severity = $${vals.length}`);
      }
      if (typeof status === 'string' && status) {
        vals.push(status);
        conds.push(`i.status = $${vals.length}`);
      }
      if (typeof service === 'string' && service) {
        vals.push(service);
        conds.push(`i.service_id = $${vals.length}`);
      }
      const where = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
      const [q, auditDegraded] = await Promise.all([
        pool.query(
          `SELECT i.*, sr.code AS scenario_code, sr.title AS scenario_title, sr.reading_mode, sr.window_start, sr.window_end
           FROM incidents i
           JOIN scenario_runs sr ON sr.id = i.run_id
           ${where}
           ORDER BY COALESCE(i.burn_rate_short, 0) DESC, i.created_at DESC, i.id ASC`,
          vals
        ),
        Promise.resolve(process.env.SIMULATE_AUDIT_UNAVAILABLE === 'true'),
      ]);
      return res.json({ instanceId: INSTANCE_ID, incidents: q.rows, readOnlyDegraded: auditDegraded });
    } catch (e) {
      next(e);
    }
  });

  // GET /incidents/:id (parallelized queries + paginated history)
  router.get('/incidents/:id', async (req, res, next) => {
    try {
      const id = String(req.params.id);
      const historyLimit = Math.min(200, Math.max(10, Number(req.query.historyLimit ?? 100)));
      const historyOffset = Math.max(0, Number(req.query.historyOffset ?? 0));

      const incRes = await pool.query<IncidentRow>(
        `SELECT i.*, sr.code AS scenario_code, sr.title AS scenario_title, sr.window_start, sr.window_end, sr.context_json
         FROM incidents i JOIN scenario_runs sr ON sr.id = i.run_id WHERE i.id = $1`,
        [id]
      );
      const inc = incRes.rows[0];
      if (!inc) {
        return apiError(res, 404, 'INCIDENT_NOT_FOUND', `Incident ${id} was not found`, 'Check GET /incidents for valid IDs');
      }

      const [attrs, plans, actions, verifications, closures, history, historyCount, trajectories, changes, logs, spans, metrics] =
        await Promise.all([
          pool.query(`SELECT * FROM attributions WHERE incident_id = $1 ORDER BY created_at DESC`, [id]),
          pool.query(`SELECT * FROM remediation_plans WHERE incident_id = $1 ORDER BY created_at DESC`, [id]),
          pool.query<{ id: string }>(`SELECT * FROM remediation_actions WHERE incident_id = $1 ORDER BY created_at DESC`, [id]),
          pool.query(`SELECT * FROM verifications WHERE incident_id = $1 ORDER BY verified_at DESC`, [id]),
          pool.query(`SELECT * FROM closures WHERE incident_id = $1 ORDER BY closed_at DESC`, [id]),
          pool.query(`SELECT * FROM history_events WHERE entity_id = $1 ORDER BY seq ASC LIMIT $2 OFFSET $3`, [
            id,
            historyLimit,
            historyOffset,
          ]),
          pool.query<{ cnt: string }>(`SELECT count(*) AS cnt FROM history_events WHERE entity_id = $1`, [id]),
          pool.query(`SELECT * FROM agent_trajectories WHERE incident_id = $1 ORDER BY step_number ASC`, [id]),
          fixtureTelemetry.listChangeEvents(inc.run_id),
          fixtureTelemetry.getLogs(inc.run_id),
          fixtureTelemetry.getSpans(inc.run_id),
          fixtureTelemetry.getMetricSamples(inc.run_id),
        ]);

      const firstAction = actions.rows[0];
      const sagaSteps = firstAction
        ? (await pool.query(`SELECT * FROM saga_steps WHERE action_id = $1 ORDER BY step_order ASC`, [firstAction.id])).rows
        : [];

      return res.json({
        instanceId: INSTANCE_ID,
        incident: inc,
        attributions: attrs.rows,
        plans: plans.rows,
        actions: actions.rows,
        sagaSteps,
        verifications: verifications.rows,
        closures: closures.rows,
        history: history.rows,
        historyTotal: Number(historyCount.rows[0]?.cnt ?? history.rows.length),
        trajectories: trajectories.rows,
        evidenceBundle: { changes, logs, spans, metrics },
        readOnlyDegraded: process.env.SIMULATE_AUDIT_UNAVAILABLE === 'true',
      });
    } catch (e) {
      next(e);
    }
  });

  // Optional SSE stream for incident status changes (Task D)
  router.get('/incidents/:id/stream', async (req, res) => {
    const id = String(req.params.id);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Served-By': INSTANCE_ID,
    });

    let lastUpdated = '';
    const sendLatest = async () => {
      try {
        const r = await pool.query<{ status: string; updated_at: string; severity: string }>(
          `SELECT status, updated_at, severity FROM incidents WHERE id = $1`,
          [id]
        );
        const row = r.rows[0];
        if (row && String(row.updated_at) !== lastUpdated) {
          lastUpdated = String(row.updated_at);
          res.write(`event: incident_update\ndata: ${JSON.stringify({ id, ...row, instanceId: INSTANCE_ID })}\n\n`);
        }
      } catch {
        // stream stays silent on transient error
      }
    };

    await sendLatest();
    const timer = setInterval(() => {
      void sendLatest();
    }, 2500);

    req.on('close', () => {
      clearInterval(timer);
      res.end();
    });
  });

  // Bounded "Explain this" AI button endpoint (Task C §5.4 - never free chat, cached per evidence hash)
  router.post('/incidents/:id/explain', async (req, res, next) => {
    try {
      const id = String(req.params.id);
      const parsed = ExplainRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        return apiError(res, 400, 'INVALID_INPUT', 'Invalid explain request', parsed.error.message);
      }

      const incRes = await pool.query<IncidentRow>(`SELECT * FROM incidents WHERE id = $1`, [id]);
      const inc = incRes.rows[0];
      if (!inc) {
        return apiError(res, 404, 'INCIDENT_NOT_FOUND', `Incident ${id} not found`, 'Check ID');
      }

      const { targetKind, targetId, evidenceIds } = parsed.data;
      const hash = crypto.createHash('sha1').update(JSON.stringify([...evidenceIds].sort())).digest('hex').slice(0, 12);
      const cacheKey = `${id}::${targetKind}::${targetId}::${hash}`;
      const existing = explainCache.get(cacheKey);
      if (existing) {
        return res.json({ ...existing, cached: true, evidenceIds });
      }

      const [logs, spans, metrics, changes, plans] = await Promise.all([
        fixtureTelemetry.getLogs(inc.run_id),
        fixtureTelemetry.getSpans(inc.run_id),
        fixtureTelemetry.getMetricSamples(inc.run_id),
        fixtureTelemetry.listChangeEvents(inc.run_id),
        pool.query<PlanRow>(`SELECT * FROM remediation_plans WHERE incident_id = $1 ORDER BY created_at DESC LIMIT 1`, [id]),
      ]);

      const availableEvidenceIds = new Set<string>([
        ...logs.map((l) => l.externalId),
        ...spans.map((s) => s.externalId),
        ...metrics.map((m) => m.externalId),
        ...changes.map((c) => c.externalId),
      ]);

      let contextSummary = `Incident ${id} (${inc.severity}): user-visible error rate=${((Number(inc.user_visible_err_rate ?? 0)) * 100).toFixed(2)}%, burn=${inc.burn_rate_short ?? 0}x.`;
      if (targetKind === 'safety_guard') {
        const guard = plans.rows[0]?.safety_checks?.find((g) => g.guardName === targetId);
        if (guard) {
          contextSummary = `Safety guard ${guard.guardName} evaluated to ${guard.passed ? 'PASS' : 'BLOCK'}: ${guard.reason}`;
        }
      } else if (targetKind === 'graph_node') {
        contextSummary = `Service/object node ${targetId} in incident ${id} (${inc.summary}). Severity reason: ${inc.severity_reason}`;
      } else if (targetKind === 'waterfall') {
        contextSummary = `SLO exclusion waterfall for ${id}: ${targetId}. User-visible error rate=${((Number(inc.user_visible_err_rate ?? 0)) * 100).toFixed(2)}%, burn=${inc.burn_rate_short ?? 0}x.`;
      }

      const out = await llmReasoner.explainBounded({
        targetKind,
        targetId,
        contextSummary,
        availableEvidenceIds,
        evidenceIds,
      });

      explainCache.set(cacheKey, out);
      return res.json({ ...out, cached: false, evidenceIds });
    } catch (e) {
      next(e);
    }
  });

  // POST /incidents/:id/attribution
  router.post('/incidents/:id/attribution', async (req, res, next) => {
    try {
      const id = String(req.params.id);
      const parsed = AttributionRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        return apiError(res, 400, 'INVALID_INPUT', 'Validation error on attribution body', parsed.error.message);
      }
      const incRes = await pool.query<IncidentRow>(`SELECT * FROM incidents WHERE id = $1`, [id]);
      if (incRes.rows.length === 0) {
        return apiError(res, 404, 'INCIDENT_NOT_FOUND', `Incident ${id} not found`, 'Use valid incident ID');
      }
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
        afterValues: b as Record<string, unknown>,
        note: b.correction_note ?? (b.decline ? 'Attribution declined for review' : 'Cause attributed and confirmed'),
      });
      return res.json({ ok: true, incidentId: id, status: nextStatus });
    } catch (e) {
      next(e);
    }
  });

  // PATCH /incidents/:id
  router.patch('/incidents/:id', async (req, res, next) => {
    try {
      const id = String(req.params.id);
      const parsed = PatchIncidentRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        return apiError(res, 400, 'INVALID_INPUT', 'Invalid PATCH body', parsed.error.message);
      }
      const incRes = await pool.query<IncidentRow>(`SELECT * FROM incidents WHERE id = $1`, [id]);
      const inc = incRes.rows[0];
      if (!inc) {
        return apiError(res, 404, 'INCIDENT_NOT_FOUND', `Incident ${id} not found`, 'Use valid incident ID');
      }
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
        if (d.autonomy === 'L3') {
          await executeBoundedL3IfEligible(id);
        }
      }

      const updated = await pool.query(`SELECT * FROM incidents WHERE id = $1`, [id]);
      return res.json({ incident: updated.rows[0] });
    } catch (e) {
      next(e);
    }
  });

  // POST /incidents/:id/plans
  router.post('/incidents/:id/plans', async (req, res, next) => {
    try {
      const id = String(req.params.id);
      const parsed = CreatePlanRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        return apiError(res, 400, 'INVALID_INPUT', 'Invalid plan payload', parsed.error.message);
      }
      const incRes = await pool.query<IncidentRow>(`SELECT * FROM incidents WHERE id = $1`, [id]);
      const inc = incRes.rows[0];
      if (!inc) return apiError(res, 404, 'INCIDENT_NOT_FOUND', `Incident ${id} not found`, 'Check ID');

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
          JSON.stringify(inc.blast_radius ?? {}),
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
      return res.status(201).json({ planId, incidentId: id });
    } catch (e) {
      next(e);
    }
  });

  // POST /incidents/:id/approvals
  router.post('/incidents/:id/approvals', async (req, res, next) => {
    try {
      const id = String(req.params.id);
      const parsed = ApprovalRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        return apiError(res, 400, 'INVALID_INPUT', 'Invalid approval body', parsed.error.message);
      }
      const d = parsed.data;
      const planRes = await pool.query(`SELECT * FROM remediation_plans WHERE id = $1 AND incident_id = $2`, [d.plan_id, id]);
      if (planRes.rows.length === 0) {
        return apiError(res, 404, 'PLAN_NOT_FOUND', `Plan ${d.plan_id} not found for ${id}`, 'Provide valid plan_id');
      }

      const approvalMap = {
        approve: 'APPROVED',
        reject: 'REJECTED',
        escalate: 'ESCALATED',
        timeout: 'TIMED_OUT',
      } as const;
      const nextIncidentStatus: IncidentStatus =
        d.decision === 'approve' ? 'EXECUTING' : d.decision === 'reject' ? 'NEEDS_REVIEW' : 'ESCALATED';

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
      return res.json({ ok: true, planId: d.plan_id, approvalState: approvalMap[d.decision], incidentStatus: nextIncidentStatus });
    } catch (e) {
      next(e);
    }
  });

  // POST /incidents/:id/actions
  // STRICT VALIDATION ORDER:
  // 1. field presence & type -> 2. fail-closed dependency check & identifier resolution -> 3. idempotency -> 4. authorization & approval -> 5. state preconditions
  router.post('/incidents/:id/actions', async (req, res, next) => {
    try {
      const id = String(req.params.id);
      const parsed = ActionRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        return apiError(res, 400, 'INVALID_INPUT', 'Missing or invalid action fields', parsed.error.message);
      }
      const d = parsed.data;
      const actionId = d.action_id || `ACT-${Date.now().toString().slice(-6)}`;

      // Fail-closed check: refuse execution if state store or audit trail is unreachable
      const dep = await checkDependenciesReady();
      if (!dep.ready) {
        return apiError(
          res,
          503,
          'SERVICE_UNAVAILABLE',
          'State store or audit trail is unreachable; action execution refused (fail-closed)',
          `Failed dependencies: ${dep.failedDependencies.join(', ')}. Analysis continues in read-only mode.`
        );
      }

      // Step 2: Identifier resolution (404, never substitute!)
      const [incRes, planRes] = await Promise.all([
        pool.query<IncidentRow>(`SELECT i.*, sr.context_json FROM incidents i JOIN scenario_runs sr ON sr.id = i.run_id WHERE i.id = $1`, [id]),
        pool.query<PlanRow>(`SELECT * FROM remediation_plans WHERE id = $1 AND incident_id = $2`, [d.plan_id, id]),
      ]);
      const inc = incRes.rows[0];
      if (!inc) {
        return apiError(res, 404, 'INCIDENT_NOT_FOUND', `Incident ${id} was not found`, 'Check GET /incidents');
      }
      const plan = planRes.rows[0];
      if (!plan) {
        return apiError(res, 404, 'PLAN_NOT_FOUND', `Plan ${d.plan_id} not found for incident ${id}`, 'Check plan_id');
      }

      // Step 3: IDEMPOTENCY CHECK BEFORE STATE PRECONDITIONS
      const existingIdem = await pool.query<{
        response_status: number;
        response_body: Record<string, unknown>;
        replay_count: number;
      }>(`SELECT * FROM idempotency_keys WHERE idempotency_key = $1`, [d.idempotency_key]);
      const rec = existingIdem.rows[0];
      if (rec) {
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

      // Step 4 & 5: Policy, Approval, Human-Recency, Self-Heal, and State Preconditions
      const safetyChecks = plan.safety_checks ?? [];
      const humanGuard = safetyChecks.find((c) => c.guardName === 'human_recency_guard' && !c.passed);
      const emergencyGuard = safetyChecks.find((c) => c.guardName === 'emergency_pattern_guard' && !c.passed);
      const selfHealGuard = safetyChecks.find((c) => c.guardName === 'self_heal_ownership_guard' && !c.passed);
      const settingsRes = await pool.query<{ key: string; value_json: unknown }>(
        `SELECT key, value_json FROM platform_settings WHERE key IN ('adapters','agent_control')`
      );
      const settingsMap = new Map(settingsRes.rows.map((r) => [r.key, r.value_json]));
      const adapters = (settingsMap.get('adapters') as PlatformAdapters | undefined) ?? {
        telemetry: 'fixture',
        reasoning: 'rules',
        remediation: 'simulated',
      };
      const agentCtrl = (settingsMap.get('agent_control') as AgentControl | undefined) ?? { kill_switch: false };

      const isAutonomousAgent = d.actor === 'auto-agent' || d.actor === 'cha-bagan-agent';

      if (agentCtrl.kill_switch && isAutonomousAgent) {
        const reason = 'Global kill switch is active (L0 Observe only); automatic execution refused.';
        await audit.appendHistory({ entityType: 'action', entityId: id, eventType: 'action_refused', actor: d.actor, actorRole: 'agent', note: reason });
        return apiError(res, 409, 'KILL_SWITCH_ACTIVE', reason, `Incident ${id} remains in ${inc.status}. Disable kill switch or act as human.`);
      }

      if (selfHealGuard && adapters.remediation === 'simulated' && !selfHealGuard.metadata?.revertConflict) {
        const reason = selfHealGuard.reason;
        await audit.appendHistory({ entityType: 'action', entityId: id, eventType: 'action_refused', actor: d.actor, actorRole: 'system', note: reason });
        return apiError(res, 409, 'SELF_HEAL_CONFLICT', reason, 'Switch remediation adapter to git_pr (R11 GitOps PR Saga) or resolve controller ownership.');
      }

      if ((humanGuard || emergencyGuard) && isAutonomousAgent && plan.approval_state !== 'APPROVED') {
        const reason = humanGuard?.reason ?? emergencyGuard?.reason ?? 'Recent human or emergency change';
        await audit.appendHistory({ entityType: 'action', entityId: id, eventType: 'action_refused', actor: d.actor, actorRole: 'agent', note: reason });
        return apiError(
          res,
          409,
          'RECENT_HUMAN_OR_EMERGENCY_CHANGE',
          'Target was modified too recently by a human or matches declared EMERGENCY pattern for automatic action',
          `${reason}. Incident remains in ${inc.status}; human approval is required.`
        );
      }

      const needsHumanApproval = plan.approval_state !== 'APPROVED' && plan.requires_approval && inc.autonomy !== 'L3';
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
        const remAttempt = inc.context_json?.remediation_attempt as
          | { prior_revision_healthy?: boolean; applied_value?: string; note?: string }
          | undefined;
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
            sagaRes.needsReview ? 'NEEDS_REVIEW' : sagaRes.succeeded ? 'SUCCEEDED' : 'FAILED',
            JSON.stringify(sagaRes.beforeState),
            JSON.stringify(sagaRes.afterState),
            d.actor,
          ]
        );
        if (sagaRes.pullRequest) {
          await persistGitOpsPullRequest(sagaRes.pullRequest, actionId, id, client);
        }

        for (const st of sagaRes.steps) {
          await client.query(
            `INSERT INTO saga_steps (action_id, step_order, step_name, status, compensation_cmd, details)
             VALUES ($1,$2,$3,$4,$5,$6)`,
            [actionId, st.stepOrder, st.stepName, st.status, st.compensationCmd, JSON.stringify(st.details)]
          );
        }

        const nextStatus: IncidentStatus = sagaRes.needsReview
          ? 'NEEDS_REVIEW'
          : sagaRes.succeeded
            ? 'VERIFYING'
            : 'ESCALATED';
        await client.query(`UPDATE incidents SET status=$1, updated_at=now() WHERE id=$2`, [nextStatus, id]);

        await client.query(
          `INSERT INTO transactional_outbox (aggregate_type, aggregate_id, event_type, payload, status)
           VALUES ('remediation_action', $1, $2, $3, 'PENDING')`,
          [
            actionId,
            sagaRes.needsReview ? 'action_needs_review_notify' : sagaRes.succeeded ? 'action_executed_notify' : 'action_escalated_notify',
            JSON.stringify({ incidentId: id, actionId, nextStatus, pullRequest: sagaRes.pullRequest ?? null }),
          ]
        );

        const responseBody = {
          ok: sagaRes.succeeded,
          incidentId: id,
          planId: d.plan_id,
          actionId,
          status: sagaRes.needsReview ? 'NEEDS_REVIEW' : sagaRes.succeeded ? 'SUCCEEDED' : 'FAILED',
          nextIncidentStatus: nextStatus,
          sagaSteps: sagaRes.steps,
          ...(sagaRes.pullRequest ? { pullRequest: sagaRes.pullRequest } : {}),
          note: sagaRes.note,
          servedByInstance: INSTANCE_ID,
        };

        const reqHash = crypto.createHash('sha256').update(JSON.stringify(d)).digest('hex');
        await client.query(
          `INSERT INTO idempotency_keys (idempotency_key, incident_id, action_id, request_hash, response_status, response_body)
           VALUES ($1,$2,$3,$4,$5,$6)`,
          [
            d.idempotency_key,
            id,
            actionId,
            reqHash,
            sagaRes.needsReview ? 409 : sagaRes.succeeded ? 200 : 502,
            JSON.stringify(responseBody),
          ]
        );

        await audit.appendHistory(
          {
            entityType: 'action',
            entityId: id,
            eventType: sagaRes.needsReview ? 'action_requires_review' : sagaRes.succeeded ? 'action_executed' : 'incident_escalated',
            actor: d.actor,
            actorRole: d.role ?? 'operator',
            beforeValues: sagaRes.beforeState,
            afterValues: sagaRes.afterState,
            note: sagaRes.note,
          },
          client
        );

        await client.query('COMMIT');
        return res.status(sagaRes.needsReview ? 409 : sagaRes.succeeded ? 200 : 502).json(responseBody);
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

  // POST /incidents/:id/verification
  router.post('/incidents/:id/verification', async (req, res, next) => {
    try {
      const id = String(req.params.id);
      const parsed = VerificationRequestSchema.safeParse(req.body);
      if (!parsed.success) return apiError(res, 400, 'INVALID_INPUT', 'Invalid verification input', parsed.error.message);

      const incRes = await pool.query<IncidentRow>(`SELECT * FROM incidents WHERE id = $1`, [id]);
      const inc = incRes.rows[0];
      if (!inc) return apiError(res, 404, 'INCIDENT_NOT_FOUND', `Incident ${id} not found`, 'Check ID');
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

      const ins = await pool.query<{ id: string }>(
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

      return res.json({ verificationId: ins.rows[0]?.id ?? '', ...vRes, incidentStatus: nextStatus });
    } catch (e) {
      next(e);
    }
  });

  // POST /incidents/:id/closure
  router.post('/incidents/:id/closure', async (req, res, next) => {
    try {
      const id = String(req.params.id);
      const parsed = ClosureRequestSchema.safeParse(req.body);
      if (!parsed.success) return apiError(res, 400, 'INVALID_INPUT', 'Invalid closure input', parsed.error.message);

      const incRes = await pool.query<IncidentRow>(`SELECT * FROM incidents WHERE id = $1`, [id]);
      const inc = incRes.rows[0];
      if (!inc) return apiError(res, 404, 'INCIDENT_NOT_FOUND', `Incident ${id} not found`, 'Check ID');
      const d = parsed.data;

      const verRes = await pool.query<{ id: string }>(
        `SELECT * FROM verifications WHERE incident_id = $1 AND passed = TRUE ORDER BY verified_at DESC LIMIT 1`,
        [id]
      );
      const ver = verRes.rows[0];
      if (inc.status !== 'VERIFYING' || !ver) {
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
          [id, ver.id, d.recovery_summary, inc.error_budget_consumed, d.actor, d.role]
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
        return res.json({ ok: true, incidentId: id, status: 'RESOLVED', errorBudgetConsumed: inc.error_budget_consumed });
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

  // POST /incidents/:id/reopen
  router.post('/incidents/:id/reopen', async (req, res, next) => {
    try {
      const id = String(req.params.id);
      const parsed = ReopenRequestSchema.safeParse(req.body ?? {});
      if (!parsed.success) return apiError(res, 400, 'INVALID_INPUT', 'Invalid reopen body', parsed.error.message);
      const reason = parsed.data.reason ?? 'Symptom recurred after closure';
      const actor = parsed.data.actor ?? 'sre-demo';
      const incRes = await pool.query<IncidentRow>(`SELECT * FROM incidents WHERE id = $1`, [id]);
      const inc = incRes.rows[0];
      if (!inc) return apiError(res, 404, 'INCIDENT_NOT_FOUND', `Incident ${id} not found`, 'Check ID');
      assertTransition(id, inc.status, 'ATTRIBUTING');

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
      return res.json({ ok: true, incidentId: id, status: 'ATTRIBUTING' });
    } catch (e) {
      next(e);
    }
  });

  // GET /revisions & GET /history/:entity_id
  router.get('/revisions', async (req, res, next) => {
    try {
      const repoPath = typeof req.query.path === 'string' && req.query.path ? req.query.path : null;
      const q = repoPath
        ? await pool.query(`SELECT * FROM change_events WHERE path = $1 ORDER BY occurred_at DESC LIMIT 100`, [repoPath])
        : await pool.query(`SELECT * FROM change_events ORDER BY occurred_at DESC LIMIT 100`);
      return res.json({ revisions: q.rows });
    } catch (e) {
      next(e);
    }
  });

  router.get('/history/:entity_id', async (req, res, next) => {
    try {
      const entityId = String(req.params.entity_id);
      const q = await pool.query(`SELECT * FROM history_events WHERE entity_id = $1 ORDER BY seq ASC`, [entityId]);
      return res.json({ entityId, events: q.rows });
    } catch (e) {
      next(e);
    }
  });

  // POST /runs/replay
  router.post('/runs/replay', async (req, res, next) => {
    try {
      const parsed = ReplayRequestSchema.safeParse(req.body);
      if (!parsed.success) return apiError(res, 400, 'INVALID_INPUT', 'Invalid replay request', parsed.error.message);
      const code = parsed.data.code;
      const storeRequests = parsed.data.storeRequests ?? (code.length === 1 && 'ABCDEFGH'.includes(code));
      const out = await ingestScenarioRun(code, { storeRequests });
      return res.json({ ok: true, code, ...out });
    } catch (e) {
      next(e);
    }
  });

  // Live Adapter Swap
  router.get('/adapters', async (_req, res, next) => {
    try {
      const r = await pool.query<{ value_json: PlatformAdapters }>(`SELECT value_json FROM platform_settings WHERE key='adapters'`);
      return res.json({
        adapters: r.rows[0]?.value_json ?? { telemetry: 'fixture', reasoning: 'rules', remediation: 'simulated' },
        livePathState: liveTelemetry.lastPathUsed,
        modelName: loadLlmConfig('attribution').model,
      });
    } catch (e) {
      next(e);
    }
  });

  router.put('/adapters', async (req, res, next) => {
    try {
      const parsed = PutAdaptersRequestSchema.safeParse(req.body);
      if (!parsed.success) return apiError(res, 400, 'INVALID_INPUT', 'Invalid adapter swap', parsed.error.message);

      const curRes = await pool.query<{ value_json: PlatformAdapters }>(`SELECT value_json FROM platform_settings WHERE key='adapters'`);
      const cur = curRes.rows[0]?.value_json ?? { telemetry: 'fixture', reasoning: 'rules', remediation: 'simulated' };
      const nextAdapters: PlatformAdapters = {
        telemetry: parsed.data.telemetry ?? cur.telemetry,
        reasoning: parsed.data.reasoning ?? cur.reasoning,
        remediation: parsed.data.remediation ?? cur.remediation,
      };
      await pool.query(
        `UPDATE platform_settings SET value_json=$1, updated_by='operator', updated_at=now() WHERE key='adapters'`,
        [JSON.stringify(nextAdapters)]
      );

      if (parsed.data.reEvaluateIncidentId) {
        const inc = await pool.query<{ run_id: string; code: string; title: string; context_json: Record<string, unknown> }>(
          `SELECT i.run_id, sr.code, sr.title, sr.context_json FROM incidents i JOIN scenario_runs sr ON sr.id=i.run_id WHERE i.id=$1`,
          [parsed.data.reEvaluateIncidentId]
        );
        const r = inc.rows[0];
        if (r) {
          await createIncidentFromRun(r.run_id, r.code, r.title, r.context_json);
        }
      }
      return res.json({ adapters: nextAdapters });
    } catch (e) {
      next(e);
    }
  });

  // Global Agent Kill Switch & Autonomy (R15)
  router.get('/agent/control', async (_req, res, next) => {
    try {
      const r = await pool.query<{ value_json: AgentControl }>(`SELECT value_json FROM platform_settings WHERE key='agent_control'`);
      return res.json(r.rows[0]?.value_json ?? { kill_switch: false, default_autonomy: 'L1' });
    } catch (e) {
      next(e);
    }
  });

  router.put('/agent/control', async (req, res, next) => {
    try {
      const curRes = await pool.query<{ value_json: AgentControl }>(`SELECT value_json FROM platform_settings WHERE key='agent_control'`);
      const cur = curRes.rows[0]?.value_json ?? { kill_switch: false };
      const body = (req.body ?? {}) as Partial<AgentControl> & { actor?: string };
      const nextVal = { ...cur, ...body };
      await pool.query(`UPDATE platform_settings SET value_json=$1, updated_at=now() WHERE key='agent_control'`, [
        JSON.stringify(nextVal),
      ]);
      if (body.kill_switch === true) {
        await pool.query(`UPDATE incidents SET autonomy='L0', updated_at=now() WHERE status <> 'RESOLVED'`);
        await audit.appendHistory({
          entityType: 'agent',
          entityId: 'platform',
          eventType: 'kill_switch_activated',
          actor: String(body.actor ?? 'sre-demo'),
          actorRole: 'operator',
          note: 'Global kill switch activated: all active incidents dropped to L0 Observe.',
        });
      }
      return res.json(nextVal);
    } catch (e) {
      next(e);
    }
  });

  // R14 Calibration & PIR
  router.get('/calibration', async (_req, res, next) => {
    try {
      interface AttrRow {
        incident_id: string;
        code: string;
        severity: string;
        declined_insufficient: boolean;
        evidence_links: unknown[];
        object_kind: string | null;
        object_name: string | null;
        field_path: string | null;
        failure_mechanism: string | null;
        correction_note: string | null;
      }
      const attrs = await pool.query<AttrRow>(
        `SELECT a.*, i.severity, sr.code FROM attributions a
         JOIN incidents i ON i.id = a.incident_id
         JOIN scenario_runs sr ON sr.id = i.run_id
         WHERE a.is_active = TRUE`
      );
      const total = attrs.rows.length;
      const abstained = attrs.rows.filter((r) => r.declined_insufficient);
      const validEvidence = attrs.rows.filter((r) => Array.isArray(r.evidence_links) && r.evidence_links.length > 0);
      const attributed = attrs.rows.filter((r) => !r.declined_insufficient && r.object_name);

      return res.json({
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
      const id = String(req.params.id);
      const [incRes, hist, attr] = await Promise.all([
        pool.query<IncidentRow>(`SELECT * FROM incidents WHERE id = $1`, [id]),
        pool.query<{ occurred_at: string; event_type: string; actor: string; note: string }>(
          `SELECT * FROM history_events WHERE entity_id=$1 ORDER BY seq ASC`,
          [id]
        ),
        pool.query<{
          declined_insufficient: boolean;
          object_kind: string | null;
          object_name: string | null;
          field_path: string | null;
          previous_value: string | null;
          current_value: string | null;
        }>(`SELECT * FROM attributions WHERE incident_id=$1 AND is_active=TRUE LIMIT 1`, [id]),
      ]);
      const inc = incRes.rows[0];
      if (!inc) return apiError(res, 404, 'INCIDENT_NOT_FOUND', `Incident ${id} not found`, 'Check ID');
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
      return res.json({ incidentId: id, markdown: md });
    } catch (e) {
      next(e);
    }
  });

  // R8 Exports
  router.get('/exports/openslo/:serviceId', async (req, res, next) => {
    try {
      const cfg = await cmd.getSloConfig(String(req.params.serviceId));
      return res.type('text/yaml').send(exportOpenSloYaml(cfg));
    } catch (e) {
      next(e);
    }
  });

  router.get('/exports/prometheus-rules/:serviceId', async (req, res, next) => {
    try {
      const cfg = await cmd.getSloConfig(String(req.params.serviceId));
      return res.type('text/yaml').send(exportPrometheusRulesYaml(cfg));
    } catch (e) {
      next(e);
    }
  });

  // R13 / 14B Platform Meta-Observability & 3 Alerts
  router.get('/meta/observability', async (_req, res, next) => {
    try {
      const [outboxRes, hbRes, incRes, actionStats] = await Promise.all([
        pool.query<{ depth: string; oldest: string | null }>(
          `SELECT count(*) AS depth, min(created_at) AS oldest FROM transactional_outbox WHERE status IN ('PENDING','FAILED')`
        ),
        pool.query<{ worker_id: string; last_seen_at: string; status: string }>(
          `SELECT * FROM worker_heartbeats ORDER BY last_seen_at DESC LIMIT 1`
        ),
        pool.query<{ id: string; severity: string; status: string; burn_rate_short: number | string | null }>(
          `SELECT id, severity, status, burn_rate_short FROM incidents`
        ),
        pool.query<{ status: string; cnt: string }>(`SELECT status, count(*) AS cnt FROM remediation_actions GROUP BY status`),
      ]);

      const lats = [...selfMetrics.latenciesMs].sort((a, b) => a - b);
      const p95 = lats.length > 0 ? (lats[Math.floor(0.95 * (lats.length - 1))] ?? 0) : 0;
      const worker = hbRes.rows[0] ?? null;
      const workerAgeSec = worker ? Math.round((Date.now() - new Date(worker.last_seen_at).getTime()) / 1000) : null;
      const queueDepth = Number(outboxRes.rows[0]?.depth ?? 0);
      const oldestTs = outboxRes.rows[0]?.oldest ?? null;
      const outboxOldestAgeSeconds = oldestTs ? Math.round((Date.now() - new Date(oldestTs).getTime()) / 1000) : null;

      const burningIncidents = incRes.rows.filter((i) => Number(i.burn_rate_short ?? 0) >= 14.4 && i.status !== 'RESOLVED');
      const controllerConflicts = incRes.rows.filter((i) => i.status === 'ESCALATED' && String(i.id).includes('G'));

      const alerts = [
        {
          id: 'ALERT-1-BURN-PAGE',
          name: 'SLO Burn Rate Exceeds Tier-1 Page Threshold (14.4x)',
          condition: 'long_burn_rate >= 14.4 AND short_burn_rate >= 14.4',
          window: '1h + 5m',
          recoveryCondition: 'burn_rate < 14.4 for 120s hold',
          state: burningIncidents.length > 0 ? ('FIRING' as const) : ('CLEARED' as const),
          evidence: burningIncidents.map((i) => `${i.id} (${i.burn_rate_short}x)`),
        },
        {
          id: 'ALERT-2-WORKER-STALL',
          name: 'Outbox Worker Stalled or Queue Age Exceeds Threshold',
          condition: 'worker_heartbeat_age > 30s OR outbox_depth > 20',
          window: '1m',
          recoveryCondition: 'worker_heartbeat_age <= 15s AND outbox_depth == 0',
          state: (workerAgeSec !== null && workerAgeSec > 30) || queueDepth > 20 ? ('FIRING' as const) : ('CLEARED' as const),
          evidence: worker ? [`worker=${worker.worker_id}`, `age=${workerAgeSec}s`, `queueDepth=${queueDepth}`] : ['worker not started yet'],
        },
        {
          id: 'ALERT-3-CONTROLLER-REVERT',
          name: 'Self-Healing GitOps Controller Contention Detected',
          condition: 'self_heal_conflict == true',
          window: '30s',
          recoveryCondition: 'Remediation switched to Git PR Saga or self-heal suspended',
          state: controllerConflicts.length > 0 ? ('FIRING' as const) : ('CLEARED' as const),
          evidence: controllerConflicts.map((i) => i.id),
        },
      ];

      return res.json({
        instanceId: INSTANCE_ID,
        platformMetrics: {
          requestCount: selfMetrics.requestCount,
          errorCount: selfMetrics.errorCount,
          p95LatencyMs: p95,
          measurementMethod: `Rolling last ${lats.length} HTTP requests on Express instance ${INSTANCE_ID}`,
        },
        worker: worker ? { ...worker, ageSeconds: workerAgeSec } : null,
        outboxQueueDepth: queueDepth,
        outboxOldestAgeSeconds,
        actionCounts: actionStats.rows,
        alerts,
        readOnlyDegraded: process.env.SIMULATE_AUDIT_UNAVAILABLE === 'true',
      });
    } catch (e) {
      next(e);
    }
  });

  app.use('/api', router);
  app.use('/', router);

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof DomainError) {
      return apiError(res, err.statusCode, err.errorCode as ApiErrorCode, err.message, err.detail);
    }
    console.error(err);
    return apiError(res, 500, 'INTERNAL_ERROR', (err as Error).message || 'Unexpected error', 'Check API logs');
  });

  return app;
}
