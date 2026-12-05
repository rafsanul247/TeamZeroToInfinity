import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectPromptInjection } from '../../core/correlate/correlator.js';
import { runIncidentAnalysisPipeline } from '../../core/pipeline.js';
import { AutonomyLevel, ChangeSource } from '../../core/types.js';
import { executeBoundedL3IfEligible } from './autonomousRunner.js';
import {
  PostgresAuditStore,
  PostgresIncidentCommand,
  SystemClockAdapter,
  pool,
} from './postgres.js';
import { PostgresFixtureTelemetryAdapter } from '../telemetry/fixtureAdapter.js';
import { LiveOtelTelemetryAdapter } from '../telemetry/liveOtelAdapter.js';
import {
  FaultReasoningAdapter,
  LlmReasoningAdapter,
  RulesReasoningAdapter,
} from '../reasoning/adapters.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LOCAL_FIXTURES_DIR = path.resolve(__dirname, '../../../../../fixtures');
const FALLBACK_FIXTURES_DIR = path.resolve(__dirname, '../../../../../../pset_final/fixtures');
export const FIXTURES_DIR = fs.existsSync(LOCAL_FIXTURES_DIR) ? LOCAL_FIXTURES_DIR : FALLBACK_FIXTURES_DIR;

interface RawFixture {
  reading?: string;
  title: string;
  window: { start: string; end: string; step_seconds?: number; requests_per_second?: number };
  context?: Record<string, unknown>;
  request_observations?: { columns: string[]; rows: Array<Array<string | number | boolean>> };
  metric_series?: Array<{ id: string; name: string; labels?: Record<string, string>; window_start: string; window_end: string; value: number }>;
  log_lines?: Array<{ id: string; timestamp: string; service: string; level: string; message: string; trace_id?: string; request_id?: string; response_flags?: string; upstream_cluster?: string; reporter?: string }>;
  trace_spans?: Array<{ id: string; trace_id: string; span_id: string; parent_span_id?: string; service: string; span_kind: string; status_code: string; attributes?: Record<string, unknown> }>;
  config_revisions?: Array<{ id: string; committed_at: string; merged_at?: string; synced_at?: string; repository?: string; path?: string; object_kind?: string; object_name?: string; field?: string; previous_value?: string; current_value?: string; commit_sha?: string; author?: string; is_emergency?: boolean; message?: string }>;
  counters?: Array<{ name: string; type?: string; labels?: Record<string, string>; points?: Array<number | null>; values?: Array<number | null> }>;
  otlp?: {
    logs?: {
      resourceLogs?: Array<{
        resource?: { attributes?: RawFixtureOtlpAttr[] };
        scopeLogs?: Array<{ logRecords?: Array<{ attributes?: RawFixtureOtlpAttr[]; body?: { stringValue?: string }; timeUnixNano?: string; severityText?: string; traceId?: string }> }>;
      }>;
    };
    traces?: {
      resourceSpans?: Array<{
        resource?: { attributes?: RawFixtureOtlpAttr[] };
        scopeSpans?: Array<{ spans?: Array<{ attributes?: RawFixtureOtlpAttr[]; kind?: number; status?: { code?: number }; traceId: string; spanId: string; parentSpanId?: string }> }>;
      }>;
    };
  };
  change_events?: Array<{
    source: string;
    author?: string;
    user?: string;
    actor?: string;
    path?: string;
    resource?: string;
    flag?: string;
    at: string;
    repo?: string;
    field?: string;
    previous?: string;
    current?: string;
    value?: string;
    sha?: string;
    revision?: string;
    merged_by?: string;
    signed?: boolean;
    squash?: boolean;
    is_emergency?: boolean;
    change_record?: string;
    message?: string;
    note?: string;
  }>;
}

interface AgentControlSettings {
  kill_switch?: boolean;
  default_autonomy?: AutonomyLevel;
  max_agent_steps?: number;
  max_tool_calls?: number;
  max_identical_plans?: number;
  max_actions_per_hour?: number;
}

interface RawFixtureOtlpAttr {
  key: string;
  value?: Record<string, unknown>;
}

function parseOtlpAttributes(attrs: RawFixtureOtlpAttr[] = []): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const a of attrs) {
    const v = a.value ?? {};
    out[a.key] = v['stringValue'] ?? v['intValue'] ?? v['doubleValue'] ?? v['boolValue'] ?? null;
  }
  // Anti-Corruption Layer (Sec 19): normalise old http.status_code -> http.response.status_code
  if (out['http.status_code'] !== undefined && out['http.response.status_code'] === undefined) {
    out['http.response.status_code'] = out['http.status_code'];
  }
  return out;
}

export function resolveFixturePath(code: string): { filePath: string; kind: 'part1' | 'advanced'; cleanCode: string } {
  if (code === 'R') {
    // Scenario R uses A as telemetry + FaultReasoningAdapter
    return {
      filePath: path.join(FIXTURES_DIR, 'corrected', 'scenario-A.compact.json'),
      kind: 'part1',
      cleanCode: 'R',
    };
  }
  if (code.startsWith('variants/')) {
    const name = code.replace('variants/', '');
    return {
      filePath: path.join(FIXTURES_DIR, 'advanced', 'variants', `${name}.json`),
      kind: 'advanced',
      cleanCode: code,
    };
  }
  if (code.startsWith('part1/')) {
    const letter = code.replace('part1/', '');
    return {
      filePath: path.join(FIXTURES_DIR, `scenario-${letter}.compact.json`),
      kind: 'part1',
      cleanCode: code,
    };
  }
  const clean = code.replace('corrected/', '').replace('advanced/', '');
  if ('ABCDEFGH'.includes(clean) && clean.length === 1) {
    return {
      filePath: path.join(FIXTURES_DIR, 'corrected', `scenario-${clean}.compact.json`),
      kind: 'part1',
      cleanCode: clean,
    };
  }
  return {
    filePath: path.join(FIXTURES_DIR, 'advanced', `scenario-${clean}.json`),
    kind: 'advanced',
    cleanCode: clean,
  };
}

export async function ingestScenarioRun(
  code: string,
  options?: { storeRequests?: boolean }
): Promise<{ runId: string; incidentId: string }> {
  const { filePath, kind, cleanCode } = resolveFixturePath(code);
  if (!fs.existsSync(filePath)) {
    throw new Error(`Fixture not found for scenario "${code}" at ${filePath}`);
  }
  const data = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as RawFixture;
  const storeRequests = options?.storeRequests ?? true;

  // Idempotent cleanup if re-seeding same code (delete incidents first to clear attributions FK)
  await pool.query(`DELETE FROM incidents WHERE run_id IN (SELECT id FROM scenario_runs WHERE code = $1)`, [cleanCode]);
  await pool.query(`DELETE FROM scenario_runs WHERE code = $1`, [cleanCode]);

  const runRes = await pool.query(
    `INSERT INTO scenario_runs (code, reading_mode, title, window_start, window_end, step_seconds, requests_per_sec, context_json)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
    [
      cleanCode,
      kind === 'part1' ? (data.reading ?? 'corrected') : 'advanced',
      cleanCode === 'R' ? 'Faulty model outputs (Scenario R)' : data.title,
      data.window.start,
      data.window.end,
      data.window.step_seconds ?? 60,
      data.window.requests_per_second ?? null,
      JSON.stringify(data.context ?? {}),
    ]
  );
  const runId = runRes.rows[0].id as string;

  if (kind === 'part1') {
    // Batch insert request_observations (30k rows in chunks of 3000)
    if (storeRequests && data.request_observations?.rows) {
      const cols = data.request_observations.columns;
      const rows = data.request_observations.rows;
      const startMs = new Date(data.window.start).getTime();
      const idxTs = cols.indexOf('timestamp');
      const idxRoute = cols.indexOf('route');
      const idxSvc = cols.indexOf('service');
      const idxOutcome = cols.indexOf('outcome');
      const idxAttempt = cols.indexOf('attempt_number');
      const idxCanary = cols.indexOf('is_canary');
      const idxMesh = cols.indexOf('mesh_rejected');
      const idxLat = cols.indexOf('latency_ms');

      const CHUNK = 10000;
      for (let i = 0; i < rows.length; i += CHUNK) {
        const slice = rows.slice(i, i + CHUNK);
        const extIds: string[] = [];
        const obsAts: string[] = [];
        const routes: string[] = [];
        const svcIds: string[] = [];
        const outcomes: string[] = [];
        const attempts: number[] = [];
        const canaries: boolean[] = [];
        const meshes: boolean[] = [];
        const lats: number[] = [];

        for (let j = 0; j < slice.length; j++) {
          const r = slice[j];
          if (!r) continue;
          const n = i + j + 1;
          extIds.push(`REQ-${String(n).padStart(5, '0')}`);
          obsAts.push(new Date(startMs + Number(r[idxTs]) * 1000).toISOString());
          routes.push(String(r[idxRoute] ?? ''));
          svcIds.push(String(r[idxSvc] ?? ''));
          outcomes.push(String(r[idxOutcome] ?? 'success'));
          attempts.push(Number(r[idxAttempt] ?? 1));
          canaries.push(Boolean(r[idxCanary]));
          meshes.push(Boolean(r[idxMesh]));
          lats.push(Number(r[idxLat] ?? 0));
        }
        await pool.query(
          `INSERT INTO request_observations (run_id, external_id, observed_at, route, service_id, outcome, attempt_number, is_canary, mesh_rejected, latency_ms)
           SELECT $1, * FROM unnest($2::text[], $3::timestamptz[], $4::text[], $5::text[], $6::text[], $7::int[], $8::boolean[], $9::boolean[], $10::int[])`,
          [runId, extIds, obsAts, routes, svcIds, outcomes, attempts, canaries, meshes, lats]
        );
      }
    }

    for (const m of data.metric_series ?? []) {
      await pool.query(
        `INSERT INTO metric_series (run_id, external_id, name, labels, window_start, window_end, value)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [runId, m.id, m.name, JSON.stringify(m.labels ?? {}), m.window_start, m.window_end, m.value]
      );
    }

    for (const l of data.log_lines ?? []) {
      await pool.query(
        `INSERT INTO log_lines (run_id, external_id, logged_at, service_name, level, message, trace_id, request_id, response_flags, upstream_cluster, reporter, injection_flagged)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
        [
          runId,
          l.id,
          l.timestamp,
          l.service,
          l.level,
          l.message,
          l.trace_id ?? null,
          l.request_id ?? null,
          l.response_flags ?? null,
          l.upstream_cluster ?? null,
          l.reporter ?? null,
          detectPromptInjection(l.message),
        ]
      );
    }

    for (const sp of data.trace_spans ?? []) {
      await pool.query(
        `INSERT INTO trace_spans (run_id, external_id, trace_id, span_id, parent_span_id, service_name, span_kind, status_code, is_orphan, attributes)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [
          runId,
          sp.id,
          sp.trace_id,
          sp.span_id,
          sp.parent_span_id ?? null,
          sp.service,
          sp.span_kind,
          sp.status_code,
          Boolean(!sp.parent_span_id && sp.span_kind === 'CLIENT'),
          JSON.stringify(sp.attributes ?? {}),
        ]
      );
    }

    for (const c of data.config_revisions ?? []) {
      await pool.query(
        `INSERT INTO change_events (run_id, external_id, source, occurred_at, merged_at, synced_at, repository, path, object_kind, object_name, field_path, previous_value, current_value, commit_sha, author, is_emergency, message, injection_flagged, raw_payload)
         VALUES ($1,$2,'git',$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)`,
        [
          runId,
          c.id,
          c.committed_at,
          c.merged_at ?? null,
          c.synced_at ?? null,
          c.repository ?? 'infra/mesh',
          c.path,
          c.object_kind,
          c.object_name,
          c.field,
          c.previous_value,
          c.current_value,
          c.commit_sha,
          c.author,
          Boolean(c.is_emergency),
          c.message,
          detectPromptInjection(c.message),
          JSON.stringify(c),
        ]
      );
    }
  } else {
    // Part II advanced / variant fixture
    const startMs = new Date(data.window.start).getTime();
    const stepMs = (data.window.step_seconds ?? 60) * 1000;
    const allSeriesIds: string[] = [];
    const allBuckets: number[] = [];
    const allTs: string[] = [];
    const allValues: Array<number | null> = [];

    for (const cs of data.counters ?? []) {
      const sRes = await pool.query(
        `INSERT INTO counter_series (run_id, metric_name, metric_type, labels) VALUES ($1,$2,$3,$4) RETURNING id`,
        [runId, cs.name, cs.type ?? 'counter', JSON.stringify(cs.labels ?? {})]
      );
      const seriesId = sRes.rows[0].id as string;
      const pts = cs.points ?? cs.values ?? [];
      for (let idx = 0; idx < pts.length; idx++) {
        allSeriesIds.push(seriesId);
        allBuckets.push(idx);
        allTs.push(new Date(startMs + idx * stepMs).toISOString());
        allValues.push(pts[idx] === null || pts[idx] === undefined ? null : Number(pts[idx]));
      }
    }

    const PT_CHUNK = 25000;
    for (let i = 0; i < allSeriesIds.length; i += PT_CHUNK) {
      await pool.query(
        `INSERT INTO counter_points (series_id, bucket_idx, ts, value)
         SELECT * FROM unnest($1::uuid[], $2::int[], $3::timestamptz[], $4::double precision[])`,
        [
          allSeriesIds.slice(i, i + PT_CHUNK),
          allBuckets.slice(i, i + PT_CHUNK),
          allTs.slice(i, i + PT_CHUNK),
          allValues.slice(i, i + PT_CHUNK),
        ]
      );
    }

    // OTLP logs
    let logSeq = 1;
    for (const rl of data.otlp?.logs?.resourceLogs ?? []) {
      const resAttrs = parseOtlpAttributes(rl.resource?.attributes);
      const svcName = String(resAttrs['service.name'] ?? 'payments-api');
      for (const sl of rl.scopeLogs ?? []) {
        for (const lr of sl.logRecords ?? []) {
          const attrs = parseOtlpAttributes(lr.attributes);
          const body = String(lr.body?.stringValue ?? '');
          const ts = lr.timeUnixNano ? new Date(Number(BigInt(lr.timeUnixNano) / 1000000n)).toISOString() : data.window.end;
          await pool.query(
            `INSERT INTO log_lines (run_id, external_id, logged_at, service_name, level, message, trace_id, request_id, response_flags, upstream_cluster, reporter, injection_flagged, raw_attributes)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
            [
              runId,
              `LOG-${cleanCode.replace(/[^A-Za-z0-9]/g, '')}-${logSeq++}`,
              ts,
              svcName,
              String(lr.severityText ?? 'WARN').toLowerCase(),
              body,
              lr.traceId ?? attrs['trace_id'] ?? null,
              attrs['request_id'] ?? attrs['x-request-id'] ?? null,
              attrs['response_flags'] ?? null,
              attrs['upstream_cluster'] ?? null,
              attrs['reporter'] ?? null,
              detectPromptInjection(body),
              JSON.stringify(attrs),
            ]
          );
        }
      }
    }

    // OTLP traces
    let spnSeq = 1;
    for (const rs of data.otlp?.traces?.resourceSpans ?? []) {
      const resAttrs = parseOtlpAttributes(rs.resource?.attributes);
      const svcName = String(resAttrs['service.name'] ?? 'payments-api');
      for (const ss of rs.scopeSpans ?? []) {
        for (const sp of ss.spans ?? []) {
          const attrs = parseOtlpAttributes(sp.attributes);
          const kindNum = sp.kind;
          const spanKind = kindNum === 3 ? 'CLIENT' : kindNum === 2 ? 'SERVER' : String(kindNum ?? 'INTERNAL');
          const statusCode = sp.status?.code === 2 ? 'ERROR' : 'OK';
          await pool.query(
            `INSERT INTO trace_spans (run_id, external_id, trace_id, span_id, parent_span_id, service_name, span_kind, status_code, is_orphan, attributes)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
            [
              runId,
              `SPN-${cleanCode.replace(/[^A-Za-z0-9]/g, '')}-${spnSeq++}`,
              sp.traceId,
              sp.spanId,
              sp.parentSpanId || null,
              svcName,
              spanKind,
              statusCode,
              Boolean(!sp.parentSpanId && spanKind === 'CLIENT'),
              JSON.stringify(attrs),
            ]
          );
        }
      }
    }

    // 4-Source Change Events
    let chgSeq = 1;
    for (const ce of data.change_events ?? []) {
      const src = ce.source as ChangeSource;
      const author = ce.author ?? ce.user ?? ce.actor ?? null;
      const isBot = Boolean(author && (String(author).includes('[bot]') || String(author).includes('bot@') || String(author).startsWith('system:serviceaccount')));
      let objKind: string | null = null;
      let objName: string | null = null;
      if (ce.path?.includes('destinationrules/')) {
        objKind = 'DestinationRule';
        objName = ce.path.split('/').pop()?.replace('.yaml', '') ?? null;
      } else if (ce.path?.includes('virtualservices/')) {
        objKind = 'VirtualService';
        objName = ce.path.split('/').pop()?.replace('.yaml', '') ?? null;
      } else if (ce.resource) {
        const [k, n] = String(ce.resource).split('/');
        objKind = k ?? null;
        objName = n ?? null;
      } else if (ce.flag) {
        objKind = 'FeatureFlag';
        objName = ce.flag;
      }

      await pool.query(
        `INSERT INTO change_events (run_id, external_id, source, occurred_at, repository, path, object_kind, object_name, field_path, previous_value, current_value, commit_sha, author, merged_by, service_account, signed, is_squash, is_bot, is_emergency, change_record_id, message, injection_flagged, raw_payload)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23)`,
        [
          runId,
          `CHG-${cleanCode.replace(/[^A-Za-z0-9]/g, '')}-${chgSeq++}`,
          src,
          ce.at,
          ce.repo ?? null,
          ce.path ?? null,
          objKind,
          objName,
          ce.field ?? null,
          ce.previous ?? null,
          ce.current ?? ce.value ?? null,
          ce.sha ?? ce.revision ?? null,
          author,
          ce.merged_by ?? null,
          String(ce.user ?? '').startsWith('system:serviceaccount') ? ce.user : null,
          ce.signed ?? null,
          Boolean(ce.squash),
          isBot,
          Boolean(ce.is_emergency || /^EMERGENCY-/.test(ce.message ?? '')),
          ce.change_record ?? null,
          ce.message ?? ce.note ?? null,
          detectPromptInjection(ce.message ?? ce.note),
          JSON.stringify(ce),
        ]
      );
    }
  }

  // Now execute the 8-stage pipeline on the ingested run!
  const incidentId = await createIncidentFromRun(runId, cleanCode, data.title, data.context ?? {});
  return { runId, incidentId };
}

export async function createIncidentFromRun(
  runId: string,
  code: string,
  title: string,
  context: Record<string, unknown>
): Promise<string> {
  const settingsRes = await pool.query(`SELECT key, value_json FROM platform_settings`);
  const settings = new Map(settingsRes.rows.map((r) => [r.key, r.value_json]));
  const adapters = (settings.get('adapters') as { telemetry: string; reasoning: string; remediation: string }) ?? {
    telemetry: 'fixture',
    reasoning: 'rules',
    remediation: 'simulated',
  };
  const agentCtrl = (settings.get('agent_control') as AgentControlSettings | undefined) ?? {
    kill_switch: false,
    default_autonomy: 'L1',
    max_agent_steps: 12,
    max_tool_calls: 30,
    max_identical_plans: 2,
    max_actions_per_hour: 3,
  };

  const fixtureTelemetry = new PostgresFixtureTelemetryAdapter();
  const telemetry = adapters.telemetry === 'live' ? new LiveOtelTelemetryAdapter() : fixtureTelemetry;
  const reasoningMode = code === 'R' ? 'fault' : adapters.reasoning;
  const reasoning =
    reasoningMode === 'fault'
      ? new FaultReasoningAdapter()
      : reasoningMode === 'llm'
        ? new LlmReasoningAdapter()
        : new RulesReasoningAdapter();

  const audit = new PostgresAuditStore();
  const clock = new SystemClockAdapter();
  const cmd = new PostgresIncidentCommand();

  const result = await runIncidentAnalysisPipeline({
    runId,
    scenarioCode: code,
    serviceId: 'payments-api',
    context,
    autonomyLevel: (agentCtrl.default_autonomy ?? 'L1') as AutonomyLevel,
    killSwitch: Boolean(agentCtrl.kill_switch),
    remediationAdapter: adapters.remediation === 'git_pr' ? 'git_pr' : 'simulated',
    budget: {
      maxAgentSteps: agentCtrl.max_agent_steps ?? 12,
      maxToolCalls: agentCtrl.max_tool_calls ?? 30,
      maxTokens: 60000,
      maxWallClockSeconds: 300,
      maxIdenticalPlans: agentCtrl.max_identical_plans ?? 2,
      maxActionsPerHour: agentCtrl.max_actions_per_hour ?? 3,
    },
    ports: {
      metrics: telemetry,
      logs: telemetry,
      traces: telemetry,
      changes: fixtureTelemetry,
      reasoning,
      audit,
      clock,
      cmd,
    },
  });

  const safeSlug = code.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  const incidentId = `INC-${safeSlug}`;

  await pool.query(`DELETE FROM incidents WHERE id = $1`, [incidentId]);
  await pool.query(
    `INSERT INTO incidents
     (id, run_id, service_id, summary, severity, severity_reason, status, processing_state, autonomy,
      user_visible_err_rate, internal_err_rate, retry_amplification, burn_rate_short, burn_rate_long, burn_tier,
      exclusions_breakdown, blast_radius, error_budget_consumed, error_budget_remaining)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)`,
    [
      incidentId,
      runId,
      'payments-api',
      `[${code}] ${title}`,
      result.severity,
      result.severityReason,
      result.status,
      result.processingState,
      agentCtrl.default_autonomy ?? 'L1',
      result.slo.userVisibleErrorRate,
      result.slo.internalAttemptRate,
      result.slo.retryAmplificationFactor,
      result.slo.singleWindowBurnRate,
      result.slo.longWindowBurnRate,
      result.slo.activeTier,
      JSON.stringify({
        exclusionsApplied: result.slo.exclusionsApplied,
        rawErrorRate: result.slo.rawErrorRate,
        totalRawRequests: result.slo.totalRawRequests,
        userVisibleTotal: result.slo.userVisibleTotal,
        userVisibleErrors: result.slo.userVisibleErrors,
        canaryTotal: result.slo.canaryTotal ?? 0,
        loadAmplificationRatio: result.slo.loadAmplificationRatio,
        timelineBuckets: result.slo.timelineBuckets ?? [],
        shedCount: result.slo.shedCount,
        shedRate: result.slo.shedRate,
        canaryErrorCount: result.slo.canaryErrorCount,
        tiers: result.slo.tiers,
        latencyP99Ms: result.slo.latencyP99Ms,
        scrapeGapDetected: result.slo.scrapeGapDetected,
        scrapeGapBuckets: result.slo.scrapeGapBuckets,
        counterResetsDetected: result.slo.counterResetsDetected,
        merchantAnomalies: result.slo.merchantAnomalies,
        lowTrafficRoutesGuarded: result.slo.lowTrafficRoutesGuarded,
        joinGaps: result.correlation.joinGaps,
        injectionDetections: result.correlation.injectionDetections,
        missingStats: result.correlation.missingStats,
      }),
      JSON.stringify(result.proposal?.blastRadius ?? {}),
      result.slo.errorBudgetConsumedFraction,
      result.slo.errorBudgetRemainingFraction,
    ]
  );

  // Preserve linked observations without overwriting (Sec 8)
  for (const ev of result.correlation.evidenceLinks) {
    const kind = ev.kind === 'metric' || ev.kind === 'log' || ev.kind === 'span' || ev.kind === 'change' ? ev.kind : 'metric';
    await pool.query(
      `INSERT INTO incident_observations (incident_id, obs_kind, obs_external_id, role_in_incident)
       VALUES ($1,$2,$3,'supporting') ON CONFLICT DO NOTHING`,
      [incidentId, kind, ev.id]
    );
  }

  await pool.query(
    `INSERT INTO attributions
     (incident_id, declined_insufficient, missing_evidence, object_kind, object_name, field_path, previous_value, current_value, change_event_id, commit_sha, failure_mechanism, narrative, ruled_out, candidates_ranked, evidence_links, proposed_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
    [
      incidentId,
      result.attribution.declinedInsufficient,
      JSON.stringify(result.attribution.missingEvidence),
      result.attribution.objectKind,
      result.attribution.objectName,
      result.attribution.fieldPath,
      result.attribution.previousValue,
      result.attribution.currentValue,
      result.attribution.changeEventId ?? null,
      result.attribution.commitSha,
      result.attribution.failureMechanism,
      result.attribution.narrative,
      JSON.stringify(result.attribution.ruledOut),
      JSON.stringify(result.attribution.candidatesRanked),
      JSON.stringify(result.attribution.evidenceLinks),
      result.aiMetadata.adapterUsed,
    ]
  );

  if (result.proposal) {
    const planId = `PLAN-${safeSlug}`;
    await pool.query(
      `INSERT INTO remediation_plans
       (id, incident_id, ladder_level, idempotency_class, reversibility, blast_radius, safety_checks, requires_approval, approval_state, proposed_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [
        planId,
        incidentId,
        result.proposal.ladderLevel,
        result.proposal.idempotencyClass,
        JSON.stringify({
          ...result.proposal.reversibility,
          arguments: result.proposal.arguments,
          target: result.proposal.target,
          actionType: result.proposal.actionType,
          conflictType: result.proposal.conflictType,
          predictedFluxSilentRegression: result.proposal.predictedFluxSilentRegression,
          suggestedFieldLevelPatch: result.proposal.suggestedFieldLevelPatch,
        }),
        JSON.stringify(result.proposal.blastRadius),
        JSON.stringify(result.proposal.safetyChecks),
        result.proposal.requiresApproval,
        result.proposal.blockedByController
          ? 'ESCALATED'
          : result.proposal.requiresApproval
            ? 'PENDING'
            : 'NOT_REQUIRED',
        'cha-bagan-agent',
      ]
    );
  }

  await audit.recordTrajectory(incidentId, result.trajectory);

  await audit.appendHistory({
    entityType: 'incident',
    entityId: incidentId,
    eventType: 'incident_detected',
    actor: 'slo-evaluator',
    actorRole: 'system',
    afterValues: {
      userVisibleErrorRate: result.slo.userVisibleErrorRate,
      burnRate: result.slo.burnRate,
      severity: result.severity,
    },
    note: `Evaluated ${code} (${title})`,
  });

  await audit.appendHistory({
    entityType: 'incident',
    entityId: incidentId,
    eventType: result.attribution.declinedInsufficient ? 'cause_declined' : 'cause_attributed',
    actor: result.aiMetadata.adapterUsed,
    actorRole: 'agent',
    afterValues: {
      object: result.attribution.objectName,
      field: result.attribution.fieldPath,
      commit: result.attribution.commitSha,
    },
    note: result.attribution.narrative,
  });

  if (result.status === 'ESCALATED') {
    await audit.appendHistory({
      entityType: 'incident',
      entityId: incidentId,
      eventType: 'incident_escalated',
      actor: 'safety-chain',
      actorRole: 'system',
      note: result.proposal?.blockedByController
        ? 'Blocked by self-healing controller conflict; escalated to human.'
        : 'Halted by bounded agent guardrail/budget; escalated to human.',
    });
  } else if ((agentCtrl.default_autonomy ?? 'L1') === 'L3' && !agentCtrl.kill_switch) {
    await executeBoundedL3IfEligible(incidentId);
  }

  return incidentId;
}
