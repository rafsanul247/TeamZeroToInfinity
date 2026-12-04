import { VerificationResult } from '../types.js';

export function verifyRecovery(params: {
  causeRemoved: boolean;
  postActionErrorRate: number;
  objective: number;
  postActionLatencyMs?: number | null;
  latencyThresholdMs?: number | null;
  retryStillElevating?: boolean;
  holdSeconds?: number;
  holdCompleted?: boolean;
}): VerificationResult {
  const {
    causeRemoved,
    postActionErrorRate,
    objective,
    postActionLatencyMs = null,
    latencyThresholdMs = null,
    retryStillElevating = false,
    holdSeconds = 120,
    holdCompleted = true,
  } = params;

  const allowed = 1 - objective;
  const errHealthy = postActionErrorRate <= allowed * 2; // within healthy target tolerance
  const latencyHealthy = latencyThresholdMs ? (postActionLatencyMs ?? 0) <= latencyThresholdMs : true;

  // Scenario M (Metastable retry storm): cause removed, but retries sustain overload!
  const metastableRetryStorm = causeRemoved && retryStillElevating && !errHealthy;
  const symptomResolved = errHealthy && latencyHealthy && !metastableRetryStorm;
  const passed = causeRemoved && symptomResolved && holdCompleted;

  let failureReason: string | null = null;
  if (!causeRemoved) {
    failureReason = 'Root configuration/dependency cause has not been removed.';
  } else if (metastableRetryStorm) {
    failureReason = 'Cause removed, symptom persists: metastable retry storm detected; holding load-shedding step rather than looping.';
  } else if (!symptomResolved) {
    failureReason = `Observed error rate ${(postActionErrorRate * 100).toFixed(2)}% has not recovered to objective ${(objective * 100).toFixed(2)}%.`;
  } else if (!holdCompleted) {
    failureReason = `Verification hold period (${holdSeconds}s) not yet completed.`;
  }

  return {
    causeRemoved,
    symptomResolved,
    holdSeconds,
    holdCompleted,
    observedErrRate: postActionErrorRate,
    observedLatencyMs: postActionLatencyMs,
    passed,
    metastableRetryStorm,
    failureReason,
  };
}
