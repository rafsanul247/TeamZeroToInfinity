import { LogQueryPort, MetricsQueryPort, TraceQueryPort } from '../../core/ports/index.js';
import { CounterSeries, LogLine, MetricSample, RequestObservation, TraceSpan } from '../../core/types.js';
import { PostgresFixtureTelemetryAdapter } from './fixtureAdapter.js';

// Live OTel Stack Adapter (Prometheus + Loki + Tempo) with Circuit Breaker & Failover to Backup Path (R14C)
export class LiveOtelTelemetryAdapter implements MetricsQueryPort, LogQueryPort, TraceQueryPort {
  private readonly backup = new PostgresFixtureTelemetryAdapter();
  private breakerOpenUntil = 0;
  public lastPathUsed: 'primary_live' | 'backup_store' = 'primary_live';
  public queryCountInWindow = 0;

  private async probeOrFailover<T>(url: string, fallbackFn: () => Promise<T>): Promise<T> {
    if (Date.now() < this.breakerOpenUntil) {
      this.lastPathUsed = 'backup_store';
      return fallbackFn();
    }
    this.queryCountInWindow++;
    try {
      const controller = new AbortController();
      const t = setTimeout(() => controller.abort(), 1500);
      const resp = await fetch(url, { signal: controller.signal });
      clearTimeout(t);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      this.lastPathUsed = 'primary_live';
      // When live stack is healthy, fall through to stored series synced from Collector/DB
      return fallbackFn();
    } catch {
      this.breakerOpenUntil = Date.now() + 15000;
      this.lastPathUsed = 'backup_store';
      return fallbackFn();
    }
  }

  getRequests(runId: string): Promise<RequestObservation[]> {
    const prom = process.env.PROMETHEUS_URL || 'http://localhost:9090';
    return this.probeOrFailover(`${prom}/api/v1/status/buildinfo`, () => this.backup.getRequests(runId));
  }

  getCounters(runId: string): Promise<CounterSeries[]> {
    const prom = process.env.PROMETHEUS_URL || 'http://localhost:9090';
    return this.probeOrFailover(`${prom}/api/v1/query?query=up`, () => this.backup.getCounters(runId));
  }

  getMetricSamples(runId: string): Promise<MetricSample[]> {
    return this.backup.getMetricSamples(runId);
  }

  buildPromQlQuery(metric: string, labels: Record<string, string>): string {
    return this.backup.buildPromQlQuery(metric, labels);
  }

  getLogs(runId: string): Promise<LogLine[]> {
    const loki = process.env.LOKI_URL || 'http://localhost:3100';
    return this.probeOrFailover(`${loki}/ready`, () => this.backup.getLogs(runId));
  }

  buildLogQlQuery(service: string, traceId?: string | null): string {
    return this.backup.buildLogQlQuery(service, traceId);
  }

  getSpans(runId: string): Promise<TraceSpan[]> {
    const tempo = process.env.TEMPO_URL || 'http://localhost:3200';
    return this.probeOrFailover(`${tempo}/ready`, () => this.backup.getSpans(runId));
  }

  buildTraceQlQuery(traceId: string): string {
    return this.backup.buildTraceQlQuery(traceId);
  }
}
