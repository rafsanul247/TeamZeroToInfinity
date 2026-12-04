import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const LB_URL = process.env.LB_URL || 'http://localhost:8080';
const EVIDENCE_PATH = path.resolve(process.cwd(), 'docs/evidence/lb-failover.json');

interface ProbeRecord {
  ts: string;
  status: number;
  servedBy: string | null;
  error?: string;
}

async function probeReadyz(): Promise<ProbeRecord> {
  const ts = new Date().toISOString();
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1500);
    const res = await fetch(`${LB_URL}/readyz`, { signal: controller.signal });
    clearTimeout(timer);
    return {
      ts,
      status: res.status,
      servedBy: res.headers.get('x-served-by'),
    };
  } catch (err) {
    return {
      ts,
      status: 0,
      servedBy: null,
      error: (err as Error).message,
    };
  }
}

async function waitForEnter(promptText: string): Promise<void> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  await new Promise<void>((resolve) => {
    rl.question(promptText, () => {
      rl.close();
      resolve();
    });
  });
}

async function submitIdempotentAction(incidentId: string, planId: string, target: string, idempotencyKey: string) {
  const res = await fetch(`${LB_URL}/api/incidents/${encodeURIComponent(incidentId)}/actions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      plan_id: planId,
      action: 'roll_back',
      target,
      actor: 'SRE On-Call',
      role: 'SRE On-Call',
      idempotency_key: idempotencyKey,
    }),
  });
  const body = (await res.json()) as { ok?: boolean; replayed?: boolean; replayCount?: number; servedByInstance?: string };
  return {
    status: res.status,
    servedBy: res.headers.get('x-served-by') ?? body.servedByInstance ?? null,
    body,
  };
}

async function main() {
  const autoKillFlag = process.argv.includes('--auto');
  const initialCount = 12;
  const counts = new Map<string, number>();

  console.log(`1) Sending ${initialCount} requests to ${LB_URL}/readyz...`);
  for (let i = 0; i < initialCount; i++) {
    const p = await probeReadyz();
    const key = p.servedBy ?? `status-${p.status}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  console.log('Initial X-Served-By distribution:', Object.fromEntries(counts.entries()));

  // Replay Scenario A to ensure a clean APPROVABLE incident, approve it, then submit action #1
  const replayRes = await fetch(`${LB_URL}/api/runs/replay`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: 'A' }),
  });
  if (!replayRes.ok) {
    throw new Error(`Failed to replay scenario A via LB: ${replayRes.status}`);
  }
  const replayJson = (await replayRes.json()) as { incidentId: string };
  const incidentId = replayJson.incidentId;

  const detRes = await fetch(`${LB_URL}/api/incidents/${encodeURIComponent(incidentId)}`);
  const detJson = (await detRes.json()) as { plans: Array<{ id: string; reversibility?: { target?: string } }> };
  const plan = detJson.plans[0];
  if (!plan) throw new Error(`No plan found for ${incidentId}`);

  await fetch(`${LB_URL}/api/incidents/${encodeURIComponent(incidentId)}/approvals`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      plan_id: plan.id,
      decision: 'approve',
      actor: 'Platform Engineer',
      role: 'Platform Engineer',
      rationale: 'LB failover test approval',
    }),
  });

  const idemKey = `lb-failover-${Date.now()}`;
  const target = plan.reversibility?.target ?? 'DestinationRule/ledger-service';
  const beforeKillAction = await submitIdempotentAction(incidentId, plan.id, target, idemKey);
  console.log('Action #1 (before kill):', beforeKillAction);

  if (!autoKillFlag) {
    await waitForEnter('\n2) Stop ONE API instance (e.g., api-2 on :8002) now, then press ENTER to measure failover...');
  } else {
    console.log('\n2) --auto mode: waiting for external killer signal and polling every 250ms for 10s...');
  }

  const killObservedStart = new Date().toISOString();
  const samples: ProbeRecord[] = [];
  for (let i = 0; i < 40; i++) {
    samples.push(await probeReadyz());
    await new Promise((r) => setTimeout(r, 250));
  }

  const firstFailure = samples.find((s) => s.status !== 200) ?? null;
  const distinctServers = Array.from(new Set(samples.map((s) => s.servedBy).filter(Boolean)));
  const lastSample = samples[samples.length - 1];
  const survivingServer = lastSample?.servedBy ?? distinctServers[0] ?? 'unknown';
  let lastOtherServerIdx = -1;
  samples.forEach((s, idx) => {
    if (s.servedBy && s.servedBy !== survivingServer) {
      lastOtherServerIdx = idx;
    }
  });
  const convergedAt =
    lastOtherServerIdx >= 0
      ? (samples[lastOtherServerIdx + 1]?.ts ?? samples[lastOtherServerIdx]?.ts ?? killObservedStart)
      : samples[0]?.ts ?? killObservedStart;

  const afterKillAction = await submitIdempotentAction(incidentId, plan.id, target, idemKey);
  console.log('Action #2 (after kill, same idempotency key):', afterKillAction);

  const histRes = await fetch(`${LB_URL}/api/history/${encodeURIComponent(incidentId)}`);
  const histJson = (await histRes.json()) as { events: Array<{ event_type: string; occurred_at: string; note: string }> };
  const executedCount = histJson.events.filter((e) => e.event_type === 'action_executed').length;
  const replayedCount = histJson.events.filter((e) => e.event_type === 'action_replayed').length;

  const evidence = {
    evidenceLabel: 'measured',
    balancer: 'haproxy:3.0-alpine',
    configuredHealthCheck: { endpoint: '/readyz', intervalSeconds: 2, fall: 2, rise: 2, maxRoutingWindowSeconds: 4 },
    measuredAt: new Date().toISOString(),
    initialDistribution: Object.fromEntries(counts.entries()),
    killWindowStart: killObservedStart,
    firstFailedProbe: firstFailure,
    survivingInstance: survivingServer,
    convergedAt,
    totalProbesAfterKill: samples.length,
    failedProbesAfterKill: samples.filter((s) => s.status !== 200).length,
    idempotencyVerification: {
      incidentId,
      idempotencyKey: idemKey,
      beforeKill: { status: beforeKillAction.status, servedBy: beforeKillAction.servedBy, replayed: Boolean(beforeKillAction.body.replayed) },
      afterKill: { status: afterKillAction.status, servedBy: afterKillAction.servedBy, replayed: Boolean(afterKillAction.body.replayed), replayCount: afterKillAction.body.replayCount ?? 0 },
      historyExecutedCount: executedCount,
      historyReplayedCount: replayedCount,
    },
  };

  fs.mkdirSync(path.dirname(EVIDENCE_PATH), { recursive: true });
  fs.writeFileSync(EVIDENCE_PATH, JSON.stringify(evidence, null, 2));
  console.log(`\nWrote measured failover evidence to ${EVIDENCE_PATH}`);
  console.log(JSON.stringify(evidence, null, 2));

  if (executedCount !== 1 || replayedCount !== 1) {
    throw new Error(`Expected 1 action_executed and 1 action_replayed, got executed=${executedCount}, replayed=${replayedCount}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
