import {
  ChangeEventPort,
  LogQueryPort,
  MetricsQueryPort,
  TraceQueryPort,
} from '../../core/ports/index.js';
import {
  ChangeEvent,
  CounterSeries,
  LogLine,
  MetricSample,
  RequestObservation,
  TraceSpan,
} from '../../core/types.js';
import { pool } from '../db/postgres.js';

export class PostgresFixtureTelemetryAdapter
  implements MetricsQueryPort, LogQueryPort, TraceQueryPort, ChangeEventPort
{
  async getRequests(runId: string): Promise<RequestObservation[]> {
    const res = await pool.query(
      `SELECT external_id, observed_at, route, service_id, outcome, attempt_number, is_canary, mesh_rejected, latency_ms
       FROM request_observations WHERE run_id = $1 ORDER BY id`,
      [runId]
    );
    return res.rows.map((r) => ({
      externalId: r.external_id,
      observedAt: new Date(r.observed_at).toISOString(),
      route: r.route,
      serviceId: r.service_id,
      outcome: r.outcome,
      attemptNumber: r.attempt_number,
      isCanary: r.is_canary,
      meshRejected: r.mesh_rejected,
      latencyMs: r.latency_ms,
    }));
  }

  async getCounters(runId: string): Promise<CounterSeries[]> {
    const seriesRes = await pool.query(
      `SELECT id, metric_name, metric_type, labels FROM counter_series WHERE run_id = $1`,
      [runId]
    );
    if (seriesRes.rows.length === 0) return [];

    const ptsRes = await pool.query(
      `SELECT cp.series_id, cp.bucket_idx, cp.ts, cp.value
       FROM counter_points cp
       JOIN counter_series cs ON cs.id = cp.series_id
       WHERE cs.run_id = $1
       ORDER BY cp.series_id, cp.bucket_idx`,
      [runId]
    );

    const ptsBySeries = new Map<string, Array<{ bucketIdx: number; ts: string; value: number | null }>>();
    for (const p of ptsRes.rows) {
      const arr = ptsBySeries.get(p.series_id) ?? [];
      arr.push({
        bucketIdx: p.bucket_idx,
        ts: new Date(p.ts).toISOString(),
        value: p.value === null ? null : Number(p.value),
      });
      ptsBySeries.set(p.series_id, arr);
    }

    return seriesRes.rows.map((s) => ({
      id: s.id,
      metricName: s.metric_name,
      metricType: s.metric_type,
      labels: s.labels,
      points: ptsBySeries.get(s.id) ?? [],
    }));
  }

  async getMetricSamples(runId: string): Promise<MetricSample[]> {
    const res = await pool.query(
      `SELECT external_id, name, labels, window_start, window_end, value
       FROM metric_series WHERE run_id = $1 ORDER BY id`,
      [runId]
    );
    return res.rows.map((r) => ({
      externalId: r.external_id,
      name: r.name,
      labels: r.labels,
      windowStart: new Date(r.window_start).toISOString(),
      windowEnd: new Date(r.window_end).toISOString(),
      value: Number(r.value),
    }));
  }

  buildPromQlQuery(metric: string, labels: Record<string, string>): string {
    const pairs = Object.entries(labels)
      .map(([k, v]) => `${k}="${v}"`)
      .join(',');
    return `sum(increase(${metric}{${pairs}}[5m]))`;
  }

  async getLogs(runId: string): Promise<LogLine[]> {
    const res = await pool.query(
      `SELECT external_id, logged_at, service_name, level, message, trace_id, request_id, response_flags, upstream_cluster, reporter, injection_flagged
       FROM log_lines WHERE run_id = $1 ORDER BY id`,
      [runId]
    );
    return res.rows.map((r) => ({
      externalId: r.external_id,
      loggedAt: new Date(r.logged_at).toISOString(),
      serviceName: r.service_name,
      level: r.level,
      message: r.message,
      traceId: r.trace_id,
      requestId: r.request_id,
      responseFlags: r.response_flags,
      upstreamCluster: r.upstream_cluster,
      reporter: r.reporter,
      injectionFlagged: r.injection_flagged,
    }));
  }

  buildLogQlQuery(service: string, traceId?: string | null): string {
    return traceId ? `{service_name="${service}"} |= "${traceId}"` : `{service_name="${service}"}`;
  }

  async getSpans(runId: string): Promise<TraceSpan[]> {
    const res = await pool.query(
      `SELECT external_id, trace_id, span_id, parent_span_id, service_name, span_kind, status_code, is_orphan, attributes
       FROM trace_spans WHERE run_id = $1 ORDER BY id`,
      [runId]
    );
    return res.rows.map((r) => ({
      externalId: r.external_id,
      traceId: r.trace_id,
      spanId: r.span_id,
      parentSpanId: r.parent_span_id,
      serviceName: r.service_name,
      spanKind: r.span_kind,
      statusCode: r.status_code,
      isOrphan: r.is_orphan,
      attributes: r.attributes,
    }));
  }

  buildTraceQlQuery(traceId: string): string {
    return `{trace:id="${traceId}"}`;
  }

  async listChangeEvents(runId: string): Promise<ChangeEvent[]> {
    const res = await pool.query(
      `SELECT * FROM change_events WHERE run_id = $1 ORDER BY occurred_at ASC, id ASC`,
      [runId]
    );
    return res.rows.map((r) => ({
      id: Number(r.id),
      externalId: r.external_id,
      source: r.source,
      occurredAt: new Date(r.occurred_at).toISOString(),
      mergedAt: r.merged_at ? new Date(r.merged_at).toISOString() : null,
      syncedAt: r.synced_at ? new Date(r.synced_at).toISOString() : null,
      repository: r.repository,
      path: r.path,
      objectKind: r.object_kind,
      objectName: r.object_name,
      fieldPath: r.field_path,
      previousValue: r.previous_value,
      currentValue: r.current_value,
      commitSha: r.commit_sha,
      author: r.author,
      mergedBy: r.merged_by,
      serviceAccount: r.service_account,
      signed: r.signed,
      isSquash: r.is_squash,
      isBot: r.is_bot,
      isEmergency: r.is_emergency,
      changeRecordId: r.change_record_id,
      message: r.message,
      injectionFlagged: r.injection_flagged,
      rawPayload: r.raw_payload,
    }));
  }
}
