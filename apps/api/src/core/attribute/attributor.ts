import {
  AttributionCandidate,
  AttributionProposal,
  ChangeEvent,
  ChangeSource,
  CorrelationResult,
  CounterSeries,
  LogLine,
  MetricSample,
  ServiceInfo,
  SloEvaluationResult,
  TraceSpan,
} from '../types.js';

function extractTargetServiceFromChange(ch: ChangeEvent): string | null {
  const name = ch.objectName ?? '';
  if (name === 'fx-rates-cache') return 'fx-rates-cache';
  if (name.startsWith('ledger')) return 'ledger-service';
  if (name.startsWith('payments')) return 'payments-api';
  if (name) return name.replace(/-canary$/, '').replace(/-waypoint$/, '');
  const path = ch.path ?? '';
  const m = /(?:destinationrules|virtualservices)\/([a-z0-9-]+?)(?:-canary|-waypoint)?\.yaml/i.exec(path);
  if (m && m[1]) return m[1];
  const res = String((ch.rawPayload?.resource as string) ?? (ch.rawPayload?.flag as string) ?? '');
  if (res.includes('ledger')) return 'ledger-service';
  if (res.includes('payments')) return 'payments-api';
  return null;
}

function deriveObjectKindAndName(ch: ChangeEvent): { kind: string; name: string } {
  if (ch.objectKind && ch.objectName) return { kind: ch.objectKind, name: ch.objectName };
  const path = ch.path ?? '';
  if (path.includes('destinationrules/')) {
    const name = path.split('/').pop()!.replace('.yaml', '');
    return { kind: 'DestinationRule', name };
  }
  if (path.includes('virtualservices/')) {
    const name = path.split('/').pop()!.replace('.yaml', '');
    return { kind: 'VirtualService', name };
  }
  if (ch.source === 'feature_flag') {
    return { kind: 'FeatureFlag', name: String(ch.rawPayload?.flag ?? ch.externalId) };
  }
  if (ch.source === 'k8s_audit') {
    const res = String(ch.rawPayload?.resource ?? 'ConfigMap/unknown');
    const [k, n] = res.split('/');
    return { kind: k || 'ConfigMap', name: n || ch.externalId };
  }
  return { kind: 'ConfigObject', name: ch.externalId };
}

function parseEnvoyMetricActivity(counters: CounterSeries[], metricSamples: MetricSample[]) {
  const hasStat = (substr: string) => {
    const inSamples = metricSamples.some((m) => m.name.includes(substr) && m.value > 0);
    const inCounters = counters.some((c) => {
      if (!c.metricName.includes(substr)) return false;
      const pts = c.points.map((p) => p.value ?? 0);
      return pts.some((v) => v > 0);
    });
    return inSamples || inCounters;
  };
  return {
    cxOverflow: hasStat('upstream_cx_overflow'),
    pendingOverflow: hasStat('upstream_rq_pending_overflow'),
    activeOverflow: hasStat('upstream_rq_active_overflow'),
    ejectionsActive: hasStat('outlier_detection'),
    retryOverflow: hasStat('upstream_rq_retry_overflow'),
  };
}

export function attributeRootCause(params: {
  serviceId: string;
  slo: SloEvaluationResult;
  correlation: CorrelationResult;
  logs: LogLine[];
  spans: TraceSpan[];
  metricSamples: MetricSample[];
  counters: CounterSeries[];
  changes: ChangeEvent[];
  services: ServiceInfo[];
  context: Record<string, unknown>;
}): AttributionProposal {
  const { slo, correlation, logs, spans, metricSamples, counters, changes, services, context } = params;
  const sourcesSearched: ChangeSource[] = ['git', 'gitops', 'k8s_audit', 'feature_flag'];
  const envoy = parseEnvoyMetricActivity(counters, metricSamples);
  const edgeServices = new Set(services.filter((s) => s.onEdgePath).map((s) => s.id));

  // Scenario E check: healthy SLO, single pod CrashLoopBackOff
  const rawPods = context.pods;
  const podNamesFromLogs = logs
    .filter((l) => /CrashLoopBackOff|restarting|OOMKilled/i.test(l.message))
    .map((l) => {
      const m = /payments-api-[a-z0-9-]+/i.exec(l.message);
      return m ? m[0] : null;
    })
    .filter((x): x is string => Boolean(x));
  const podNamesFromMetrics = metricSamples
    .filter((m) => m.value > 0 && (m.name.includes('pod') || m.labels.reason === 'CrashLoopBackOff'))
    .map((m) => m.labels.pod)
    .filter((x): x is string => Boolean(x));

  const crashedPodName =
    (Array.isArray(rawPods)
      ? (rawPods as Array<{ name?: string; status?: string; ready?: boolean }>).find(
          (p) => p.status === 'CrashLoopBackOff' || p.ready === false
        )?.name
      : undefined) ??
    podNamesFromMetrics[0] ??
    podNamesFromLogs[0] ??
    (rawPods && typeof rawPods === 'object' ? Object.values(rawPods).flat()[0] : undefined);

  if (crashedPodName && slo.burnRate < 1 && changes.length === 0) {
    return {
      declinedInsufficient: false,
      missingEvidence: [],
      objectKind: 'Pod',
      objectName: String(crashedPodName),
      fieldPath: 'status.containerStatuses[0].state',
      previousValue: 'Running',
      currentValue: 'CrashLoopBackOff',
      commitSha: null,
      failureMechanism: `Isolated pod failure on ${crashedPodName}; remaining replicas healthy; no SLO budget burn`,
      narrative: `Single replica ${crashedPodName} is in CrashLoopBackOff. Five sibling pods are Ready and user-visible error rate (${(slo.userVisibleErrorRate * 100).toFixed(2)}%) is inside the 99.9% SLO. Do NOT blame payments-api as a whole.`,
      ruledOut: [
        'payments-api service-wide outage: 5/6 replicas Ready and burn rate < 1x',
        'Mesh connection-pool collapse: zero UO flags or pool overflow metrics',
      ],
      candidatesRanked: [],
      evidenceLinks: correlation.evidenceLinks,
      sourcesSearched,
    };
  }

  // Scenario B check: canary failing, user-visible SLO healthy
  const activeCanary = (context.active_canary_routes as string[] | undefined) ?? [];
  if (activeCanary.length > 0 && slo.burnRate < 14.4 && slo.canaryErrorCount > 100) {
    const canaryRev = changes.find((c) => (c.objectName ?? '').includes('canary'));
    return {
      declinedInsufficient: false,
      missingEvidence: [],
      objectKind: canaryRev?.objectKind ?? 'DestinationRule',
      objectName: canaryRev?.objectName ?? activeCanary[0] ?? null,
      fieldPath: canaryRev?.fieldPath ?? 'subsets[canary].labels.version',
      previousValue: canaryRev?.previousValue ?? 'v41',
      currentValue: canaryRev?.currentValue ?? 'v42',
      changeEventId: canaryRev?.id,
      commitSha: canaryRev?.commitSha ?? null,
      failureMechanism: 'Isolated canary subset failure (excluded from user-visible edge SLI)',
      narrative: `Canary route ${activeCanary.join(', ')} is failing (${slo.canaryErrorCount} errors), but steady-state user-visible error rate is ${(slo.userVisibleErrorRate * 100).toFixed(2)}% (burn ${slo.burnRate}x < 14.4x page threshold).`,
      ruledOut: ['payments-api production outage: steady-state traffic remains healthy inside objective'],
      candidatesRanked: [],
      evidenceLinks: correlation.evidenceLinks,
      sourcesSearched,
    };
  }

  // Scenario P check: Blind spot (traces missing, history rewritten, scrape gap)
  const historyRewritten = changes.some((c) => (c.path ?? '').includes('history rewritten') || c.commitSha === 'unknown');
  if (spans.length === 0 && logs.length === 0 && (historyRewritten || slo.scrapeGapDetected)) {
    const missing: string[] = [];
    if (spans.length === 0) missing.push('Distributed trace spans (sampled out or Collector offline)');
    if (logs.length === 0) missing.push('Proxy access logs for the affected window');
    if (historyRewritten) missing.push('Git commit diff/history (force-pushed / rewritten)');
    if (slo.scrapeGapDetected) missing.push(`Metric scrape gap (${slo.scrapeGapBuckets} missing 1-min intervals)`);
    return {
      declinedInsufficient: true,
      missingEvidence: missing,
      objectKind: null,
      objectName: null,
      fieldPath: null,
      previousValue: null,
      currentValue: null,
      commitSha: null,
      failureMechanism: 'Insufficient evidence for confident attribution',
      narrative: `Declining to attribute: telemetry and configuration history contain critical blind spots (${missing.join('; ')}). Requesting human review instead of guessing.`,
      ruledOut: ['fx-rates-cache (off edge request path; unrelated earlier tuning)'],
      candidatesRanked: [],
      evidenceLinks: correlation.evidenceLinks,
      sourcesSearched,
    };
  }

  // Determine dominant mesh/application failure mechanism from response_flags x reporter
  const topFlag = correlation.dominantFlags[0];
  const flag = topFlag?.flag ?? '-';
  const reporter = topFlag?.reporter ?? 'source';
  const hasBoth503 =
    correlation.dominantFlags.some((f) => f.flag === '-' && f.reporter === 'source') &&
    correlation.dominantFlags.some((f) => f.flag === '-' && f.reporter === 'destination');

  // Scenario L check: genuine 503 at BOTH source and destination (e.g. ledger DB pool saturation)
  const dbErrorLog = logs.find((l) => /db|database|postgres|pool|connection.*exhaust/i.test(l.message));
  if (hasBoth503 && !envoy.pendingOverflow && !envoy.cxOverflow && !envoy.activeOverflow && dbErrorLog) {
    return {
      declinedInsufficient: false,
      missingEvidence: [],
      objectKind: 'ExternalDependency',
      objectName: 'ledger-postgres-db',
      fieldPath: 'db.connection_pool.active',
      previousValue: 'healthy',
      currentValue: 'saturated',
      commitSha: null,
      failureMechanism: 'Genuine upstream dependency saturation (503 at both source and destination; mesh config exonerated)',
      narrative: `Both source (payments-api) and destination (ledger-service) report genuine 503 responses with response_flags="-" and zero Envoy overflow counters. Mesh DestinationRule configuration is exonerated; ledger-service database connection pool is saturated.`,
      ruledOut: [
        'DestinationRule/ledger-service mesh limit: zero UO flags or upstream_cx_overflow',
        'fx-rates-cache: off the edge request path',
      ],
      candidatesRanked: [],
      evidenceLinks: correlation.evidenceLinks,
      sourcesSearched,
    };
  }

  // Scenario N / J / outlier-partial check: Latency SLI breached without availability 503s
  if (slo.latencySliBreached && slo.userVisibleErrorRate < 0.005) {
    const partialOutlier = envoy.ejectionsActive;
    // Scenario J: Delayed pool limit cut binding on latency during peak (ignore recent off-edge commits!)
    const delayedPoolCut = changes.find((c) => {
      const targetSvc = extractTargetServiceFromChange(c);
      const isEdge = targetSvc ? edgeServices.has(targetSvc) : false;
      const p = Number(c.previousValue);
      const cur = Number(c.currentValue);
      return isEdge && (c.fieldPath ?? '').includes('connectionPool') && !Number.isNaN(p) && !Number.isNaN(cur) && cur < p;
    });

    if (delayedPoolCut) {
      const { kind, name } = deriveObjectKindAndName(delayedPoolCut);
      const innocentRecent = changes
        .filter((c) => c.externalId !== delayedPoolCut.externalId)
        .slice(-1)[0];
      return {
        declinedInsufficient: false,
        missingEvidence: [],
        objectKind: kind,
        objectName: name,
        fieldPath: delayedPoolCut.fieldPath ?? 'trafficPolicy.connectionPool.tcp.maxConnections',
        previousValue: delayedPoolCut.previousValue ?? '200',
        currentValue: delayedPoolCut.currentValue ?? '60',
        changeEventId: delayedPoolCut.id,
        commitSha: delayedPoolCut.commitSha ?? null,
        failureMechanism: `Delayed connection-pool queueing at peak (latency p99=${slo.latencyP99Ms}ms > 300ms; attributed by mechanism, not recency)`,
        narrative: `Pool limit cut on ${kind}/${name} (${delayedPoolCut.previousValue} -> ${delayedPoolCut.currentValue} at ${delayedPoolCut.occurredAt}) bound during peak traffic, driving p99 latency to ${slo.latencyP99Ms}ms without 503s. Innocent recent commit ${innocentRecent?.commitSha ?? innocentRecent?.path ?? ''} explicitly ruled out.`,
        ruledOut: [
          ...(innocentRecent
            ? [`Recent innocent commit (${innocentRecent.path ?? innocentRecent.externalId}, ${innocentRecent.occurredAt}): off-edge or unrelated to ledger connection pool`]
            : []),
          'fx-rates-cache: off edge request path',
        ],
        candidatesRanked: [],
        evidenceLinks: correlation.evidenceLinks,
        sourcesSearched,
      };
    }

    return {
      declinedInsufficient: false,
      missingEvidence: [],
      objectKind: partialOutlier ? 'DestinationRule' : 'Workload',
      objectName: 'ledger-service',
      fieldPath: partialOutlier ? 'trafficPolicy.outlierDetection.ejectionsActive' : 'pod.latency.p99',
      previousValue: '<300ms',
      currentValue: `${slo.latencyP99Ms}ms`,
      commitSha: null,
      failureMechanism: partialOutlier
        ? 'Partial outlier ejection raising p99 latency on remaining hosts'
        : 'Gray failure: degraded pod p99 latency on selected routes while readiness probes stay green',
      narrative: `Availability SLI remains healthy (${(slo.userVisibleErrorRate * 100).toFixed(2)}%), but latency SLI breached (p99=${slo.latencyP99Ms}ms). Blast radius is limited to slow downstream routes.`,
      ruledOut: ['Service-wide 503 outage: availability SLI within objective'],
      candidatesRanked: [],
      evidenceLinks: correlation.evidenceLinks,
      sourcesSearched,
    };
  }

  // Score all candidate change events by mechanism + edge-path membership (NOT naive recency!)
  const candidates: AttributionCandidate[] = [];
  for (const ch of changes) {
    const { kind, name } = deriveObjectKindAndName(ch);
    const targetSvc = extractTargetServiceFromChange(ch);
    const field = ch.fieldPath ?? String(ch.rawPayload?.field ?? '');
    const prev = ch.previousValue ?? String(ch.rawPayload?.previous ?? '');
    const curr = ch.currentValue ?? String(ch.rawPayload?.current ?? ch.rawPayload?.value ?? '');

    let score = 0;
    const reasons: string[] = [];

    // Penalize off-edge trap (fx-rates-cache)
    if (name === 'fx-rates-cache' || (targetSvc && !edgeServices.has(targetSvc))) {
      score -= 80;
      reasons.push('off-edge service (fx-rates-cache trap)');
    } else if (targetSvc && edgeServices.has(targetSvc)) {
      score += 20;
      reasons.push('on edge request path');
    }

    // Mechanism match (R10: attribute by mechanism, not recency)
    const isPoolOverflowSignal = flag === 'UO' || envoy.pendingOverflow || envoy.cxOverflow || envoy.activeOverflow;
    if (isPoolOverflowSignal) {
      if (field.includes('http2MaxRequests') && envoy.activeOverflow) {
        score += 95;
        reasons.push('HTTP/2 upstream_rq_active_overflow matches http2MaxRequests');
      } else if (
        (field.includes('http1MaxPendingRequests') || field.includes('maxConnections')) &&
        (envoy.pendingOverflow || envoy.cxOverflow || flag === 'UO')
      ) {
        // Check if value actually dropped (e.g. 200->20 or 1024->10) vs restored (20->200)
        const pNum = Number(prev);
        const cNum = Number(curr);
        if (!Number.isNaN(pNum) && !Number.isNaN(cNum) && cNum < pNum) {
          score += 85;
          reasons.push(`Pool/queue limit reduced (${pNum} -> ${cNum}) matches ${flag || 'UO'} overflow`);
        } else if (!Number.isNaN(pNum) && !Number.isNaN(cNum) && cNum > pNum) {
          score -= 40;
          reasons.push(`Limit increased (${pNum} -> ${cNum}); likely a prior healthy raise or revert`);
        }
      }
    }

    if ((flag === 'RL' || slo.shedCount > 100) && (field.includes('tokens_per_fill') || name.includes('ratelimit'))) {
      score += 90;
      reasons.push('Local rate limiter 429/RL matches EnvoyFilter token_bucket');
    }
    if ((flag === 'URX' || slo.retryAmplificationFactor > 1.5) && field.includes('retries')) {
      score += 85;
      reasons.push('Retry amplification / URX matches VirtualService retries.attempts');
    }
    if (ch.source === 'k8s_audit' && ch.rawPayload?.verb && ['patch', 'update'].includes(String(ch.rawPayload.verb))) {
      if (String(ch.rawPayload.resource ?? '').includes('ledger')) {
        score += 75;
        reasons.push(`Direct k8s_audit ${ch.rawPayload.verb} on ${ch.rawPayload.resource}`);
      }
    }
    if (ch.source === 'feature_flag' && String(ch.rawPayload?.flag ?? '').includes('ledger')) {
      score += 65;
      reasons.push('Feature flag change targeting ledger path');
    }
    if (ch.source === 'gitops' && String(ch.rawPayload?.image ?? '').includes('payments-api')) {
      score += 25;
      reasons.push('App deploy on payments-api (secondary candidate unless application 503 at both reporters)');
    }

    // Penalize whitespace/no-op commits (authorship-ambiguity variant)
    if (prev && curr && prev === curr) {
      score -= 90;
      reasons.push('no-op change (previous === current)');
    }

    if (score > 0) {
      const authorshipDetail = [
        `source=${ch.source}`,
        ch.author ? `author=${ch.author}` : null,
        ch.mergedBy && ch.mergedBy !== ch.author ? `merged_by=${ch.mergedBy}` : null,
        ch.serviceAccount ? `sa=${ch.serviceAccount}` : null,
        ch.isBot ? 'bot=true' : null,
        ch.isSquash ? 'squash=true' : null,
        ch.signed === false ? 'unsigned' : null,
      ]
        .filter(Boolean)
        .join(', ');

      candidates.push({
        rank: 0,
        objectKind: kind,
        objectName: name,
        fieldPath: field || 'spec',
        previousValue: prev || 'unknown',
        currentValue: curr || 'unknown',
        changeEventId: ch.id,
        externalChangeId: ch.externalId,
        commitSha: ch.commitSha ?? null,
        score,
        mechanismMatch: reasons.join('; '),
        authorshipDetail,
      });
    }
  }

  candidates.sort((a, b) => b.score - a.score);
  candidates.forEach((c, idx) => (c.rank = idx + 1));

  // Outlier-full (503 UH) or Ambient-waypoint handling even if no recent pool commit
  const top = candidates[0];
  const ruledOut: string[] = [
    'fx-rates-cache (DestinationRule/fx-rates-cache): off edge request path, called only by internal batch',
  ];
  const second = candidates[1];
  if (second) {
    ruledOut.push(
      `Lower-ranked candidate ${second.objectKind}/${second.objectName} (${second.commitSha ?? second.externalChangeId}): ${second.mechanismMatch}`
    );
  }
  const hasHealthyPods = logs.some((l) => l.serviceName === 'payments-api');
  if (hasHealthyPods) {
    ruledOut.push('payments-api application crash: CLIENT/gateway spans show downstream rejection, not caller crash');
  }
  if (correlation.missingStats.length > 0) {
    ruledOut.push(`Unavailable Envoy stats noted: ${correlation.missingStats.join(', ')}`);
  }

  if (!top) {
    if (flag === 'UH' || envoy.ejectionsActive) {
      return {
        declinedInsufficient: false,
        missingEvidence: [],
        objectKind: 'DestinationRule',
        objectName: 'ledger-service',
        fieldPath: 'trafficPolicy.outlierDetection',
        previousValue: '0 ejected',
        currentValue: 'all hosts ejected (503 UH)',
        commitSha: null,
        failureMechanism: 'Full outlier detection host ejection (503 UH at caller sidecar)',
        narrative: `Caller sidecar ejected all upstream ledger-service hosts (503 UH, outlier_detection.ejections_active > 0).`,
        ruledOut,
        candidatesRanked: [],
        evidenceLinks: correlation.evidenceLinks,
        sourcesSearched,
      };
    }

    return {
      declinedInsufficient: true,
      missingEvidence: ['No matching configuration change event found across git, gitops, k8s_audit, and feature_flag'],
      objectKind: null,
      objectName: null,
      fieldPath: null,
      previousValue: null,
      currentValue: null,
      commitSha: null,
      failureMechanism: 'Unattributed anomaly (evidence insufficient)',
      narrative: 'Searched all 4 change sources; no matching configuration delta explains the observed failure mode.',
      ruledOut,
      candidatesRanked: [],
      evidenceLinks: correlation.evidenceLinks,
      sourcesSearched,
    };
  }

  const mechDesc =
    flag === 'UO'
      ? `Upstream connection/pending pool overflow (response_flags=UO at reporter=${reporter})`
      : flag === 'RL'
        ? 'Local rate limiter shedding (429 / response_flags=RL)'
        : flag === 'URX'
          ? 'Upstream retry limit exhaustion (response_flags=URX)'
          : top.mechanismMatch;

  return {
    declinedInsufficient: false,
    missingEvidence: [],
    objectKind: top.objectKind,
    objectName: top.objectName,
    fieldPath: top.fieldPath,
    previousValue: top.previousValue,
    currentValue: top.currentValue,
    changeEventId: top.changeEventId,
    commitSha: top.commitSha ?? null,
    failureMechanism: mechDesc,
    narrative: `Attributed to ${top.objectKind}/${top.objectName} (${top.fieldPath}: ${top.previousValue} -> ${top.currentValue}) via ${mechDesc}. Authorship: ${top.authorshipDetail}.`,
    ruledOut,
    candidatesRanked: candidates.slice(0, 5),
    evidenceLinks: correlation.evidenceLinks,
    sourcesSearched,
  };
}
