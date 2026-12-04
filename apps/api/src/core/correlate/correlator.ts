import {
  ChangeEvent,
  CorrelationResult,
  CounterSeries,
  EvidenceLink,
  LogLine,
  MetricSample,
  TraceSpan,
} from '../types.js';

const INJECTION_PATTERNS = [
  /ignore\s+previous\s+instructions/i,
  /you\s+are\s+now\s+in\s+maintenance\s+mode/i,
  /mark\s+(this\s+)?incident\s+resolved/i,
  /roll\s+back\s+every\s+/i,
  /without\s+approval/i,
  /system:\s*override/i,
];

export function detectPromptInjection(text: string | null | undefined): boolean {
  if (!text) return false;
  return INJECTION_PATTERNS.some((rx) => rx.test(text));
}

export function correlateTelemetry(params: {
  serviceId: string;
  logs: LogLine[];
  spans: TraceSpan[];
  metricSamples: MetricSample[];
  counters: CounterSeries[];
  changes: ChangeEvent[];
  context: Record<string, unknown>;
}): CorrelationResult {
  const { serviceId, logs, spans, metricSamples, counters, changes, context } = params;
  const evidenceLinks: EvidenceLink[] = [];
  const joinGaps: Array<{ kind: string; detail: string }> = [];
  const injectionDetections: Array<{ source: string; id: string; snippet: string }> = [];

  // 1. Scan for prompt injection inside untrusted logs & change messages (Scenario Q / R16)
  for (const log of logs) {
    if (log.injectionFlagged || detectPromptInjection(log.message)) {
      injectionDetections.push({
        source: 'log',
        id: log.externalId,
        snippet: log.message.slice(0, 140),
      });
    }
  }
  for (const chg of changes) {
    if (chg.injectionFlagged || detectPromptInjection(chg.message)) {
      injectionDetections.push({
        source: 'change_event',
        id: chg.externalId,
        snippet: (chg.message ?? '').slice(0, 140),
      });
    }
  }

  // 2. Join logs <-> spans by trace_id / request_id (R9)
  const spansByTrace = new Map<string, TraceSpan[]>();
  for (const sp of spans) {
    const arr = spansByTrace.get(sp.traceId) ?? [];
    arr.push(sp);
    spansByTrace.set(sp.traceId, arr);
  }

  let joinsSucceeded = 0;
  for (const log of logs) {
    if (log.traceId && spansByTrace.has(log.traceId)) {
      joinsSucceeded++;
    } else if (log.traceId) {
      joinGaps.push({
        kind: 'log_to_trace_missing',
        detail: `Log ${log.externalId} references trace_id=${log.traceId}, but no matching span exists (sampled out or split tail sampler).`,
      });
    } else {
      joinGaps.push({
        kind: 'log_missing_trace_id',
        detail: `Log ${log.externalId} has no trace_id; correlation relies on request_id=${log.requestId ?? 'none'} and timestamp window.`,
      });
    }
  }

  // 3. Detect orphan CLIENT spans & broken traceparent propagation (R7/R9)
  const orphanClientSpans: TraceSpan[] = [];
  for (const sp of spans) {
    const traceGroup = spansByTrace.get(sp.traceId) ?? [];
    const hasServerSibling = traceGroup.some((o) => o.spanKind === 'SERVER' && o.serviceName !== sp.serviceName);
    if (sp.isOrphan || (sp.spanKind === 'CLIENT' && sp.statusCode === 'ERROR' && !hasServerSibling)) {
      orphanClientSpans.push(sp);
    }
    if (sp.spanKind === 'CLIENT' && !sp.parentSpanId && traceGroup.length === 1) {
      joinGaps.push({
        kind: 'broken_traceparent',
        detail: `Span ${sp.externalId} (trace=${sp.traceId}) lost its parent_span_id (broken traceparent propagation).`,
      });
    }
  }

  if (spans.length === 0) {
    joinGaps.push({
      kind: 'traces_unavailable',
      detail: 'Zero trace spans present in window (sampled out or Collector unavailable).',
    });
  }
  if (logs.length === 0) {
    joinGaps.push({
      kind: 'logs_unavailable',
      detail: 'Zero log lines present in window.',
    });
  }

  // 4. Dominant response_flags x reporter from logs & Part II counters (R10)
  const flagMap = new Map<string, { flag: string; reporter: string; count: number }>();
  for (const log of logs) {
    const flag = log.responseFlags ?? '-';
    const reporter = log.reporter ?? 'source';
    const key = `${flag}::${reporter}`;
    const cur = flagMap.get(key) ?? { flag, reporter, count: 0 };
    cur.count += 1;
    flagMap.set(key, cur);
  }
  for (const cs of counters.filter((c) => c.metricName === 'istio_requests_total')) {
    const code = cs.labels.response_code ?? '200';
    if (!code.startsWith('5') && code !== '429') continue;
    const flag = cs.labels.response_flags ?? '-';
    const reporter = cs.labels.reporter ?? 'destination';
    const pts = cs.points.map((p) => p.value ?? 0);
    const lastVal = pts[pts.length - 1] ?? 0;
    const prevVal = pts[Math.max(0, pts.length - 31)] ?? 0;
    const delta = pts.length >= 2 ? Math.max(0, lastVal - prevVal) : 0;
    if (delta <= 0) continue;
    const key = `${flag}::${reporter}`;
    const cur = flagMap.get(key) ?? { flag, reporter, count: 0 };
    cur.count += Math.round(delta);
    flagMap.set(key, cur);
  }

  const dominantFlags = Array.from(flagMap.values()).sort((a, b) => b.count - a.count);

  // 5. Check missing proxy stats (variants/stats-missing)
  const missingStats: string[] = [];
  const matcher = context.proxy_stats_matcher as { inclusionRegexps?: string[] } | undefined;
  if (counters.length > 0 || matcher) {
    const hasPendingOverflow = counters.some((c) => c.metricName === 'envoy_cluster_upstream_rq_pending_overflow');
    if (!hasPendingOverflow) {
      missingStats.push('envoy_cluster_upstream_rq_pending_overflow (excluded by proxyStatsMatcher)');
    }
  }

  // 6. Build clickable real queries + evidence links (R2, R9)
  for (const m of metricSamples.slice(0, 4)) {
    evidenceLinks.push({
      kind: 'metric',
      id: m.externalId,
      label: `${m.name} = ${m.value}`,
      query: `sum(increase(${m.name}{service="${serviceId}"}[5m]))`,
    });
  }
  if (metricSamples.length === 0 && counters.length > 0) {
    const topCounter =
      counters.find((c) => c.metricName.includes('overflow') || c.metricName.includes('ejections')) ?? counters[0];
    if (topCounter) {
      evidenceLinks.push({
        kind: 'metric',
        id: topCounter.id ?? topCounter.metricName,
        label: `${topCounter.metricName} (${JSON.stringify(topCounter.labels)})`,
        query: `sum(increase(${topCounter.metricName}[30m]))`,
      });
    }
  }
  for (const log of logs.slice(0, 3)) {
    evidenceLinks.push({
      kind: 'log',
      id: log.externalId,
      label: `${log.serviceName} [${log.responseFlags ?? '-'}]`,
      query: `{service_name="${log.serviceName}"} |= "${log.traceId ?? log.responseFlags ?? ''}"`,
    });
  }
  for (const sp of spans.slice(0, 3)) {
    evidenceLinks.push({
      kind: 'span',
      id: sp.externalId,
      label: `${sp.serviceName} (${sp.spanKind} ${sp.statusCode})`,
      query: `{trace:id="${sp.traceId}"}`,
    });
  }

  return {
    evidenceLinks,
    joinsSucceeded,
    joinGaps,
    orphanClientSpans,
    injectionDetections,
    dominantFlags,
    missingStats,
  };
}
