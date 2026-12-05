import { Pool, PoolClient } from 'pg';
import dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import yaml from 'js-yaml';
import {
  AuditEventInput,
  AuditStorePort,
  ClockPort,
  GitOpsPullRequestRecord,
  IncidentCommandPort,
  NotificationPort,
} from '../../core/ports/index.js';
import {
  AgentTrajectoryStep,
  DomainError,
  IncidentStatus,
  ServiceInfo,
  SloConfig,
} from '../../core/types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '../../../../..');

dotenv.config({ path: path.join(ROOT_DIR, '.env') });

if (!process.env.DATABASE_URL) {
  throw new Error('DATABASE_URL is missing in .env');
}

export const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: 15,
  idleTimeoutMillis: 30000,
  ssl: process.env.DATABASE_URL.includes('sslmode=require')
    ? { rejectUnauthorized: false }
    : undefined,
});

export async function persistGitOpsPullRequest(
  record: GitOpsPullRequestRecord,
  actionId: string,
  incidentId: string,
  client: PoolClient
): Promise<void> {
  await client.query(
    `INSERT INTO gitops_pull_requests
     (id, action_id, incident_id, repository, file_path, base_branch, branch_name, commit_sha, object_kind, object_name, field_path, before_value, after_value, controller_owner, controller_status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
    [
      record.id,
      actionId,
      incidentId,
      record.repository,
      record.filePath,
      record.baseBranch,
      record.branchName,
      record.commitSha,
      record.objectKind,
      record.objectName,
      record.fieldPath,
      record.beforeValue,
      record.afterValue,
      record.controllerOwner,
      record.controllerStatus,
    ]
  );
}

export class SystemClockAdapter implements ClockPort {
  now(): Date {
    return new Date();
  }
  nowIso(): string {
    return new Date().toISOString();
  }
}

export class PostgresAuditStore implements AuditStorePort {
  async appendHistory(event: AuditEventInput, client?: PoolClient): Promise<void> {
    const q = client ?? pool;
    await q.query(
      `INSERT INTO history_events (entity_type, entity_id, event_type, actor, actor_role, before_values, after_values, note)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        event.entityType,
        event.entityId,
        event.eventType,
        event.actor,
        event.actorRole,
        event.beforeValues ? JSON.stringify(event.beforeValues) : null,
        event.afterValues ? JSON.stringify(event.afterValues) : null,
        event.note,
      ]
    );
  }

  async recordTrajectory(incidentId: string, steps: AgentTrajectoryStep[], client?: PoolClient): Promise<void> {
    const q = client ?? pool;
    await q.query('DELETE FROM agent_trajectories WHERE incident_id = $1', [incidentId]);
    for (const s of steps) {
      await q.query(
        `INSERT INTO agent_trajectories
         (incident_id, step_number, role_prompt, input_digest, reasoning_summary, tool_name, tool_arguments, tool_result, guardrail_layer, guardrail_status, guardrail_reason, duration_ms, tokens_used, model_name)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
        [
          incidentId,
          s.stepNumber,
          s.rolePrompt,
          s.inputDigest,
          s.reasoningSummary,
          s.toolName ?? null,
          s.toolArguments ? JSON.stringify(s.toolArguments) : null,
          s.toolResult ? JSON.stringify(s.toolResult) : null,
          s.guardrailLayer ?? null,
          s.guardrailStatus,
          s.guardrailReason ?? null,
          s.durationMs,
          s.tokensUsed,
          s.modelName ?? null,
        ]
      );
    }
  }

  async updateIncidentStatus(incidentId: string, nextStatus: IncidentStatus, client?: PoolClient): Promise<void> {
    const q = client ?? pool;
    await q.query(`UPDATE incidents SET status = $1, updated_at = now() WHERE id = $2`, [nextStatus, incidentId]);
  }
}

export class PostgresIncidentCommand implements IncidentCommandPort {
  async getServices(): Promise<ServiceInfo[]> {
    const res = await pool.query(
      `SELECT id, display_name, owning_team, on_edge_path, measured_at FROM services ORDER BY on_edge_path DESC, id`
    );
    return res.rows.map((r) => ({
      id: r.id,
      displayName: r.display_name,
      owningTeam: r.owning_team,
      onEdgePath: r.on_edge_path,
      measuredAt: r.measured_at,
    }));
  }

  async getSloConfig(serviceId: string): Promise<SloConfig> {
    const res = await pool.query(`SELECT * FROM slo_configs WHERE service_id = $1 LIMIT 1`, [serviceId]);
    if (res.rows.length > 0) {
      const r = res.rows[0];
      return {
        serviceId: r.service_id,
        sliType: r.sli_type,
        objective: Number(r.objective),
        latencyThresholdMs: r.latency_threshold_ms,
        windowDays: r.window_days,
        budgetingMethod: r.budgeting_method,
        minTrafficRps: Number(r.min_traffic_rps),
        exclusionsConfig: r.exclusions_config,
        burnRateLadder: r.burn_rate_ladder,
        safetyConfig: r.safety_config,
      };
    }

    // Fallback: seed from config/slo.yaml
    const sloYamlPath = path.join(ROOT_DIR, 'config', 'slo.yaml');
    const raw = yaml.load(fs.readFileSync(sloYamlPath, 'utf-8')) as {
      services?: Record<string, Partial<{ objective: number; latency_threshold_ms: number; window_days: number; budgeting_method: 'occurrences' | 'timeslices'; min_traffic_rps: number }>>;
      exclusions?: SloConfig['exclusionsConfig'];
      burn_rate_ladder?: SloConfig['burnRateLadder'];
      safety?: SloConfig['safetyConfig'];
    };
    const svcCfg = raw.services?.[serviceId] ?? raw.services?.['payments-api'] ?? {};
    const cfg: SloConfig = {
      serviceId,
      sliType: 'availability',
      objective: svcCfg.objective ?? 0.999,
      latencyThresholdMs: svcCfg.latency_threshold_ms ?? 300,
      windowDays: svcCfg.window_days ?? 30,
      budgetingMethod: svcCfg.budgeting_method ?? 'occurrences',
      minTrafficRps: svcCfg.min_traffic_rps ?? 1.0,
      exclusionsConfig: raw.exclusions ?? [],
      burnRateLadder: raw.burn_rate_ladder ?? [],
      safetyConfig: raw.safety ?? { human_change_hold_minutes: 30, emergency_pattern: '^EMERGENCY-' },
    };

    const svcExists = await pool.query(`SELECT 1 FROM services WHERE id = $1`, [serviceId]);
    if (svcExists.rows.length === 0) {
      throw new DomainError(404, 'UNKNOWN_SERVICE', `Unknown service ${serviceId}`, 'Use GET /services for valid IDs');
    }

    await pool.query(
      `INSERT INTO slo_configs (service_id, sli_type, objective, latency_threshold_ms, window_days, budgeting_method, min_traffic_rps, exclusions_config, burn_rate_ladder, safety_config)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (service_id, sli_type) DO NOTHING`,
      [
        cfg.serviceId,
        cfg.sliType,
        cfg.objective,
        cfg.latencyThresholdMs,
        cfg.windowDays,
        cfg.budgetingMethod,
        cfg.minTrafficRps,
        JSON.stringify(cfg.exclusionsConfig),
        JSON.stringify(cfg.burnRateLadder),
        JSON.stringify(cfg.safetyConfig),
      ]
    );
    return cfg;
  }
}

export class PostgresNotificationAdapter implements NotificationPort {
  async notify(channel: string, payload: Record<string, unknown>): Promise<void> {
    await pool.query(
      `INSERT INTO history_events (entity_type, entity_id, event_type, actor, actor_role, after_values, note)
       VALUES ('incident', $1, 'notification_dispatched', 'notifier-adapter', 'system', $2, $3)`,
      [
        String(payload.incidentId ?? 'platform'),
        JSON.stringify({ channel, ...payload }),
        `Notification dispatched to ${channel}`,
      ]
    );
  }
}
