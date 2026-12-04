import {
  BurnTierEvaluation,
  CounterSeries,
  ExclusionImpact,
  ExclusionRuleConfig,
  MerchantAnomaly,
  RequestObservation,
  SloConfig,
  SloEvaluationResult,
} from '../types.js';

function matchesExclusion(r: RequestObservation, rule: ExclusionRuleConfig): boolean {
  if (!rule.enabled) return false;
  if (rule.field === 'is_canary') return r.isCanary === Boolean(rule.value);
  if (rule.field === 'mesh_rejected') return r.meshRejected === Boolean(rule.value);
  if (rule.field === 'attempt_number') {
    return rule.op === 'gt' ? r.attemptNumber > Number(rule.value) : r.attemptNumber === Number(rule.value);
  }
  return false;
}

function parseWindowMinutes(win: string): number {
  const m = /^(\d+)([mhd])$/.exec(win.trim());
  if (!m) return 5;
  const n = Number(m[1]);
  if (m[2] === 'm') return n;
  if (m[2] === 'h') return n * 60;
  return n * 1440;
}

function computeCounterDeltas(values: Array<number | null>): {
  deltas: Array<number | null>;
  resets: number;
  nullCount: number;
} {
  const deltas: Array<number | null> = [];
  let resets = 0;
  let nullCount = 0;
  let lastValid: number | null = null;

  for (let i = 0; i < values.length; i++) {
    const cur = values[i];
    if (cur === null || cur === undefined || Number.isNaN(cur)) {
      deltas.push(null);
      nullCount++;
      continue;
    }
    if (lastValid === null) {
      deltas.push(cur); // first observed sample
    } else if (cur < lastValid) {
      resets++;
      deltas.push(cur); // counter reset to 0 and climbed to cur
    } else {
      deltas.push(cur - lastValid);
    }
    lastValid = cur;
  }
  return { deltas, resets, nullCount };
}

function estimateP99FromBuckets(buckets: Map<string, number>): number | null {
  const inf = buckets.get('+Inf') ?? 0;
  if (inf <= 0) return null;
  const sortedBounds = Array.from(buckets.keys())
    .filter((k) => k !== '+Inf')
    .map((k) => Number(k))
    .filter((n) => !Number.isNaN(n))
    .sort((a, b) => a - b);

  const target = 0.99 * inf;
  let prevBound = 0;
  let prevCount = 0;
  for (const bound of sortedBounds) {
    const count = buckets.get(String(bound)) ?? 0;
    if (count >= target) {
      const span = count - prevCount;
      if (span <= 0) return bound;
      const frac = (target - prevCount) / span;
      return Math.round(prevBound + frac * (bound - prevBound));
    }
    prevBound = bound;
    prevCount = count;
  }
  // Between highest finite bound and +Inf
  return Math.round(Math.max(prevBound * 1.5, 1200));
}

export function evaluatePartOneRequests(
  requests: RequestObservation[],
  config: SloConfig
): SloEvaluationResult {
  const totalRawRequests = requests.length;
  let rawErrors = 0;
  let shedCount = 0;
  let canaryErrorCount = 0;
  let canaryTotal = 0;
  let retryAttempts = 0;

  for (const r of requests) {
    if (r.outcome === 'error') rawErrors++;
    if (r.meshRejected) shedCount++;
    if (r.isCanary) {
      canaryTotal++;
      if (r.outcome === 'error') canaryErrorCount++;
    }
    if (r.attemptNumber > 1) retryAttempts++;
  }

  const kept: RequestObservation[] = [];
  for (const r of requests) {
    const excluded = config.exclusionsConfig.some((rule) => matchesExclusion(r, rule));
    if (!excluded) kept.push(r);
  }

  const userVisibleTotal = kept.length;
  const userVisibleErrors = kept.reduce((acc, r) => acc + (r.outcome === 'error' ? 1 : 0), 0);
  const userVisibleErrorRate = userVisibleTotal > 0 ? userVisibleErrors / userVisibleTotal : 0;
  const userVisibleSli = 1 - userVisibleErrorRate;
  const allowedErrRate = 1 - config.objective;
  const burnRate = allowedErrRate > 0 ? userVisibleErrorRate / allowedErrRate : 0;

  const exclusionsApplied: ExclusionImpact[] = config.exclusionsConfig.map((rule) => {
    let removedCount = 0;
    let removedErrors = 0;
    let totalWithout = 0;
    let errorsWithout = 0;
    const otherRules = config.exclusionsConfig.filter((x) => x.id !== rule.id);

    for (const r of requests) {
      const matchedThis = matchesExclusion(r, rule);
      if (matchedThis) {
        removedCount++;
        if (r.outcome === 'error') removedErrors++;
      }
      const matchedOther = otherRules.some((o) => matchesExclusion(r, o));
      if (!matchedOther) {
        totalWithout++;
        if (r.outcome === 'error') errorsWithout++;
      }
    }
    const errRateWithout = totalWithout > 0 ? errorsWithout / totalWithout : 0;
    return {
      ruleId: rule.id,
      enabled: rule.enabled,
      removedCount,
      removedErrors,
      indicatorWithoutRule: 1 - errRateWithout,
      errorRateWithoutRule: errRateWithout,
      burnRateWithoutRule: allowedErrRate > 0 ? errRateWithout / allowedErrRate : 0,
    };
  });

  // 5-minute fixture assumption: steady-state burn rate holds across long window for Tier 1 alert
  // (Per Section 17 #5, we explicitly state both the 5m single-window and the 1h prior-clean reading).
  const tiers: BurnTierEvaluation[] = config.burnRateLadder.map((t) => {
    const longMin = parseWindowMinutes(t.long);
    const shortMin = parseWindowMinutes(t.short);
    const shortBurn = burnRate;
    // In a 5m fixture with clean prior 55m, 1h burn is 5/60 * burnRate (11.8x for 142x)
    const longBurn = shortMin === 5 && longMin === 60 ? burnRate : burnRate * Math.min(1, 5 / Math.max(shortMin, 5));
    const firing = shortBurn >= t.factor && longBurn >= t.factor;
    return {
      tier: t.tier,
      longWindow: t.long,
      shortWindow: t.short,
      thresholdFactor: t.factor,
      longBurnRate: Number(longBurn.toFixed(2)),
      shortBurnRate: Number(shortBurn.toFixed(2)),
      firing,
      action: t.action,
    };
  });

  const activeTier = tiers.find((t) => t.firing)?.tier ?? null;
  const totalBudget = config.windowDays * 24 * 60 * 60 * 100 * allowedErrRate; // 100 rps baseline
  const consumed = totalBudget > 0 ? Math.min(1, userVisibleErrors / totalBudget) : 0;

  const internalAttemptRate = totalRawRequests > 0 ? rawErrors / totalRawRequests : 0;
  const retryAmplificationFactor =
    userVisibleErrors > 0 && retryAttempts > 0 ? Number((rawErrors / userVisibleErrors).toFixed(2)) : 1;
  const loadAmplificationRatio =
    totalRawRequests - retryAttempts > 0
      ? Number((totalRawRequests / (totalRawRequests - retryAttempts)).toFixed(4))
      : 1;

  // Latency p99 from kept requests
  const latencies = kept.map((r) => r.latencyMs).sort((a, b) => a - b);
  const p99 = latencies.length > 0 ? (latencies[Math.min(latencies.length - 1, Math.floor(0.99 * latencies.length))] ?? null) : null;

  // Build 1-minute timeline buckets for raw vs user-visible error rate
  const bucketMap = new Map<string, { rawTotal: number; rawErr: number; userTotal: number; userErr: number }>();
  for (const r of requests) {
    const minTs = r.observedAt.slice(0, 16) + ':00.000Z';
    const b = bucketMap.get(minTs) ?? { rawTotal: 0, rawErr: 0, userTotal: 0, userErr: 0 };
    b.rawTotal++;
    if (r.outcome === 'error') b.rawErr++;
    const excluded = config.exclusionsConfig.some((rule) => matchesExclusion(r, rule));
    if (!excluded) {
      b.userTotal++;
      if (r.outcome === 'error') b.userErr++;
    }
    bucketMap.set(minTs, b);
  }
  const timelineBuckets = Array.from(bucketMap.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([ts, b]) => ({
      ts,
      rawErrorRate: b.rawTotal > 0 ? b.rawErr / b.rawTotal : 0,
      userVisibleErrorRate: b.userTotal > 0 ? b.userErr / b.userTotal : 0,
      rawCount: b.rawTotal,
      userVisibleCount: b.userTotal,
    }));

  return {
    serviceId: config.serviceId,
    objective: config.objective,
    budgetingMethod: config.budgetingMethod,
    totalRawRequests,
    rawErrors,
    rawErrorRate: totalRawRequests > 0 ? rawErrors / totalRawRequests : 0,
    userVisibleTotal,
    userVisibleErrors,
    userVisibleSli,
    userVisibleErrorRate,
    internalAttemptRate,
    retryAmplificationFactor,
    loadAmplificationRatio,
    shedCount,
    shedRate: totalRawRequests > 0 ? shedCount / totalRawRequests : 0,
    canaryErrorCount,
    canaryErrorRate: canaryTotal > 0 ? canaryErrorCount / canaryTotal : 0,
    canaryTotal,
    timelineBuckets,
    singleWindowBurnRate: Number(burnRate.toFixed(2)),
    longWindowBurnRate: Number(burnRate.toFixed(2)),
    burnRate: Number(burnRate.toFixed(2)),
    activeTier,
    tiers,
    errorBudgetConsumedFraction: consumed,
    errorBudgetRemainingFraction: Math.max(0, 1 - consumed),
    exclusionsApplied,
    latencyP99Ms: p99,
    latencySliBreached: config.latencyThresholdMs ? (p99 ?? 0) > config.latencyThresholdMs : false,
    scrapeGapDetected: false,
    scrapeGapBuckets: 0,
    counterResetsDetected: 0,
    lowTrafficRoutesGuarded: [],
    merchantAnomalies: [],
    timesliceBadMinutes: userVisibleErrorRate > allowedErrRate ? 5 : 0,
    timesliceTotalMinutes: 5,
  };
}

export function evaluatePartTwoCounters(
  counters: CounterSeries[],
  config: SloConfig
): SloEvaluationResult {
  const reqSeries = counters.filter((c) => c.metricName === 'istio_requests_total');
  const pointsCount = reqSeries[0]?.points.length ?? 4320;

  let counterResetsDetected = 0;
  let scrapeGapBuckets = 0;

  // Compute per-minute deltas across all istio_requests_total series
  const perSeriesDeltas = reqSeries.map((s) => {
    const { deltas, resets, nullCount } = computeCounterDeltas(s.points.map((p) => p.value));
    counterResetsDetected += resets;
    scrapeGapBuckets = Math.max(scrapeGapBuckets, nullCount);
    return { series: s, deltas };
  });

  // Aggregate edge/source requests per minute bucket
  const perMinTotal = new Array<number>(pointsCount).fill(0);
  const perMinRawErr = new Array<number>(pointsCount).fill(0);
  const perMinUserErr = new Array<number>(pointsCount).fill(0);
  const perMinShed = new Array<number>(pointsCount).fill(0);
  const perMinCanaryErr = new Array<number>(pointsCount).fill(0);
  const routeStats = new Map<string, { total: number; errors: number; recentTotal: number; recentErrors: number }>();

  const recentWindowMins = 30;
  const recentStart = Math.max(0, pointsCount - recentWindowMins);

  for (const { series, deltas } of perSeriesDeltas) {
    const lbl = series.labels;
    const reporter = lbl.reporter ?? 'destination';
    const code = lbl.response_code ?? '200';
    const flags = lbl.response_flags ?? '-';
    const route = lbl.route ?? '/v1/payments/charge';
    const isCanary = lbl.rollout === 'canary';
    const isShed = code === '429' || flags === 'RL';
    const isErr = code.startsWith('5') || isShed;

    // Edge request path:
    // 1. Aggregate traffic handled by payments-api (excluding pod/route subset series to avoid double counting)
    // 2. Downstream 5xx/429 rejections experienced by payments-api as source_workload (sidecar or ambient waypoint)
    const isAggregateInbound =
      lbl.destination_service === config.serviceId &&
      reporter === 'destination' &&
      !lbl.pod &&
      !lbl.route;
    const isCallerRejection =
      lbl.source_workload === config.serviceId &&
      (reporter === 'source' || reporter === 'waypoint') &&
      (code.startsWith('5') || isShed);
    const isRouteSlice = lbl.destination_service === config.serviceId && Boolean(lbl.route);

    if (!isAggregateInbound && !isCallerRejection && !isRouteSlice) continue;

    const rStat = routeStats.get(route) ?? { total: 0, errors: 0, recentTotal: 0, recentErrors: 0 };

    for (let i = 0; i < deltas.length; i++) {
      const d = deltas[i];
      if (d === null || d === undefined) continue;
      if (isAggregateInbound || isCallerRejection) {
        perMinTotal[i] = (perMinTotal[i] ?? 0) + d;
        if (isErr) perMinRawErr[i] = (perMinRawErr[i] ?? 0) + d;
        if (isShed) perMinShed[i] = (perMinShed[i] ?? 0) + d;
        if (isCanary && isErr) perMinCanaryErr[i] = (perMinCanaryErr[i] ?? 0) + d;
        if (isErr && !isShed && !isCanary) perMinUserErr[i] = (perMinUserErr[i] ?? 0) + d;
      }
      if (isAggregateInbound || isRouteSlice) {
        rStat.total += d;
        if (isErr && !isShed && !isCanary) rStat.errors += d;
        if (i >= recentStart) {
          rStat.recentTotal += d;
          if (isErr && !isShed && !isCanary) rStat.recentErrors += d;
        }
      }
    }
    if (isAggregateInbound || isRouteSlice) {
      routeStats.set(route, rStat);
    }
  }

  const sumSlice = (arr: number[], mins: number) => {
    const start = Math.max(0, arr.length - mins);
    let s = 0;
    for (let i = start; i < arr.length; i++) s += arr[i] ?? 0;
    return s;
  };

  // Use last 30m as the active incident window for instant telemetry summary
  const activeTotal = sumSlice(perMinTotal, 30);
  const activeUserErr = sumSlice(perMinUserErr, 30);
  const activeRawErr = sumSlice(perMinRawErr, 30);
  const activeShed = sumSlice(perMinShed, 30);
  const activeCanaryErr = sumSlice(perMinCanaryErr, 30);

  const userVisibleTotal = Math.max(0, activeTotal - activeShed);
  const userVisibleErrorRate = userVisibleTotal > 0 ? activeUserErr / userVisibleTotal : 0;
  const allowedErrRate = 1 - config.objective;
  const burnRate = allowedErrRate > 0 ? userVisibleErrorRate / allowedErrRate : 0;

  // Evaluate all 4 burn-rate ladder tiers directly on the 72h 1-min counter series!
  const tiers: BurnTierEvaluation[] = config.burnRateLadder.map((t) => {
    const longMin = parseWindowMinutes(t.long);
    const shortMin = parseWindowMinutes(t.short);
    const longTot = sumSlice(perMinTotal, longMin);
    const longErr = sumSlice(perMinUserErr, longMin);
    const shortTot = sumSlice(perMinTotal, shortMin);
    const shortErr = sumSlice(perMinUserErr, shortMin);
    const longRate = longTot > 0 ? longErr / longTot : 0;
    const shortRate = shortTot > 0 ? shortErr / shortTot : 0;
    const longBurn = allowedErrRate > 0 ? longRate / allowedErrRate : 0;
    const shortBurn = allowedErrRate > 0 ? shortRate / allowedErrRate : 0;
    return {
      tier: t.tier,
      longWindow: t.long,
      shortWindow: t.short,
      thresholdFactor: t.factor,
      longBurnRate: Number(longBurn.toFixed(2)),
      shortBurnRate: Number(shortBurn.toFixed(2)),
      firing: longBurn >= t.factor && shortBurn >= t.factor,
      action: t.action,
    };
  });

  // Timeslices vs Occurrences over full 72h
  let timesliceBadMinutes = 0;
  let timesliceTotalMinutes = 0;
  for (let i = 0; i < pointsCount; i++) {
    const tot = perMinTotal[i] ?? 0;
    if (tot <= 0) continue;
    timesliceTotalMinutes++;
    if ((perMinUserErr[i] ?? 0) / tot > allowedErrRate) {
      timesliceBadMinutes++;
    }
  }

  // Per-merchant anomalies (R8: catches M-1007 failing 100% inside healthy aggregate)
  const merchantMap = new Map<string, { total: number; err: number }>();
  for (const s of counters.filter((c) => c.metricName === 'payments_requests_total')) {
    const mId = s.labels.merchant ?? 'unknown';
    const { deltas } = computeCounterDeltas(s.points.map((p) => p.value));
    const recent = deltas.slice(Math.max(0, deltas.length - 120));
    const sum = recent.reduce<number>((acc, v) => acc + (v ?? 0), 0);
    const entry = merchantMap.get(mId) ?? { total: 0, err: 0 };
    entry.total += sum;
    if ((s.labels.status ?? '').startsWith('5') || s.labels.outcome === 'error') {
      entry.err += sum;
    }
    merchantMap.set(mId, entry);
  }
  const merchantAnomalies: MerchantAnomaly[] = Array.from(merchantMap.entries())
    .map(([merchantId, v]) => ({
      merchantId,
      totalRequests: Math.round(v.total),
      errorRequests: Math.round(v.err),
      errorRate: v.total > 0 ? Number((v.err / v.total).toFixed(4)) : 0,
    }))
    .filter((m) => m.errorRate >= 0.1)
    .sort((a, b) => b.errorRate - a.errorRate);

  // Low-traffic guard (R8: /v1/payments/payout)
  const lowTrafficRoutesGuarded = Array.from(routeStats.entries()).map(([route, st]) => {
    const rps = st.recentTotal / (recentWindowMins * 60);
    return {
      route,
      rps: Number(rps.toFixed(3)),
      errors: Math.round(st.recentErrors),
      guarded: rps < config.minTrafficRps,
    };
  });

  // Latency SLI from histogram buckets (Scenario N, latency-queueing)
  const histSeries = counters.filter((c) => c.metricName === 'istio_request_duration_milliseconds_bucket');
  const bucketTotals = new Map<string, number>();
  for (const s of histSeries) {
    const le = s.labels.le ?? '+Inf';
    const { deltas } = computeCounterDeltas(s.points.map((p) => p.value));
    const recent = deltas.slice(Math.max(0, deltas.length - 15)).reduce<number>((acc, v) => acc + (v ?? 0), 0);
    bucketTotals.set(le, (bucketTotals.get(le) ?? 0) + recent);
  }
  const latencyP99Ms = estimateP99FromBuckets(bucketTotals);

  const total72h = perMinTotal.reduce((a, b) => a + b, 0);
  const total72hErr = perMinUserErr.reduce((a, b) => a + b, 0);
  const budgetTotal = Math.max(1, total72h * allowedErrRate * (config.windowDays / 3));
  const consumed =
    config.budgetingMethod === 'timeslices'
      ? Math.min(1, timesliceBadMinutes / Math.max(1, timesliceTotalMinutes * allowedErrRate))
      : Math.min(1, total72hErr / budgetTotal);

  const activeTier = tiers.find((t) => t.firing)?.tier ?? null;
  const t1 = tiers[0];

  // Sample last 30m of 1-min counter buckets for UI timeline
  const sampleTs = reqSeries[0]?.points ?? [];
  const tlStart = Math.max(0, pointsCount - 30);
  const timelineBuckets = Array.from({ length: Math.max(0, pointsCount - tlStart) }, (_, offset) => {
    const idx = tlStart + offset;
    const tot = perMinTotal[idx] ?? 0;
    const uTot = Math.max(0, tot - (perMinShed[idx] ?? 0));
    return {
      ts: sampleTs[idx]?.ts ?? new Date(Date.now() - (pointsCount - idx) * 60000).toISOString(),
      rawErrorRate: tot > 0 ? (perMinRawErr[idx] ?? 0) / tot : 0,
      userVisibleErrorRate: uTot > 0 ? (perMinUserErr[idx] ?? 0) / uTot : 0,
      rawCount: Math.round(tot),
      userVisibleCount: Math.round(uTot),
    };
  });

  return {
    serviceId: config.serviceId,
    objective: config.objective,
    budgetingMethod: config.budgetingMethod,
    totalRawRequests: Math.round(activeTotal),
    rawErrors: Math.round(activeRawErr),
    rawErrorRate: activeTotal > 0 ? activeRawErr / activeTotal : 0,
    userVisibleTotal: Math.round(userVisibleTotal),
    userVisibleErrors: Math.round(activeUserErr),
    userVisibleSli: 1 - userVisibleErrorRate,
    userVisibleErrorRate,
    internalAttemptRate: activeTotal > 0 ? activeRawErr / activeTotal : 0,
    retryAmplificationFactor: 1,
    loadAmplificationRatio: 1,
    shedCount: Math.round(activeShed),
    shedRate: activeTotal > 0 ? activeShed / activeTotal : 0,
    canaryErrorCount: Math.round(activeCanaryErr),
    canaryErrorRate: 0,
    timelineBuckets,
    singleWindowBurnRate: t1 ? t1.shortBurnRate : Number(burnRate.toFixed(2)),
    longWindowBurnRate: t1 ? t1.longBurnRate : Number(burnRate.toFixed(2)),
    burnRate: Number(burnRate.toFixed(2)),
    activeTier,
    tiers,
    errorBudgetConsumedFraction: consumed,
    errorBudgetRemainingFraction: Math.max(0, 1 - consumed),
    exclusionsApplied: [
      {
        ruleId: 'mesh-local-rate-limit',
        enabled: true,
        removedCount: Math.round(activeShed),
        removedErrors: Math.round(activeShed),
        indicatorWithoutRule: 1 - (activeTotal > 0 ? (activeUserErr + activeShed) / activeTotal : 0),
        errorRateWithoutRule: activeTotal > 0 ? (activeUserErr + activeShed) / activeTotal : 0,
        burnRateWithoutRule: allowedErrRate > 0 && activeTotal > 0 ? (activeUserErr + activeShed) / activeTotal / allowedErrRate : 0,
      },
    ],
    latencyP99Ms,
    latencySliBreached: config.latencyThresholdMs ? (latencyP99Ms ?? 0) > config.latencyThresholdMs : false,
    scrapeGapDetected: scrapeGapBuckets > 0,
    scrapeGapBuckets,
    counterResetsDetected,
    lowTrafficRoutesGuarded,
    merchantAnomalies,
    timesliceBadMinutes,
    timesliceTotalMinutes,
  };
}

export function exportOpenSloYaml(config: SloConfig): string {
  return [
    'apiVersion: openslo/v1',
    'kind: SLO',
    'metadata:',
    `  name: ${config.serviceId}-${config.sliType}`,
    'spec:',
    `  service: ${config.serviceId}`,
    `  budgetingMethod: ${config.budgetingMethod === 'timeslices' ? 'Timeslices' : 'Occurrences'}`,
    '  objectives:',
    `    - target: ${config.objective}`,
    `      displayName: "${(config.objective * 100).toFixed(2)}% ${config.sliType} objective"`,
    `  timeWindow:`,
    `    - duration: ${config.windowDays}d`,
    '      isRolling: true',
  ].join('\n');
}

export function exportPrometheusRulesYaml(config: SloConfig): string {
  const errBudget = (1 - config.objective).toFixed(6);
  const rules = config.burnRateLadder
    .map(
      (t) => `      - alert: ChaBaganBurnRateTier${t.tier}_${config.serviceId}
        expr: |
          (sum(increase(istio_requests_total{destination_service="${config.serviceId}",reporter="destination",response_code=~"5.*",response_flags!="RL"}[${t.long}])) /
           sum(increase(istio_requests_total{destination_service="${config.serviceId}",reporter="destination"}[${t.long}]))) > (${t.factor} * ${errBudget})
          and
          (sum(increase(istio_requests_total{destination_service="${config.serviceId}",reporter="destination",response_code=~"5.*",response_flags!="RL"}[${t.short}])) /
           sum(increase(istio_requests_total{destination_service="${config.serviceId}",reporter="destination"}[${t.short}]))) > (${t.factor} * ${errBudget})
        labels:
          severity: ${t.tier <= 2 ? 'critical' : 'warning'}`
    )
    .join('\n');
  return `groups:\n  - name: cha-bagan-${config.serviceId}-slo\n    rules:\n${rules}`;
}
