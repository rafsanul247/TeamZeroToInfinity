import { DomainError, IncidentStatus } from '../types.js';

// Section 9 State Machine: invalid transitions are impossible by construction.
const ALLOWED_TRANSITIONS: Record<IncidentStatus, readonly IncidentStatus[]> = {
  DETECTED: ['ATTRIBUTING', 'NEEDS_REVIEW', 'ESCALATED'],
  ATTRIBUTING: ['ATTRIBUTED', 'NEEDS_REVIEW', 'ESCALATED'],
  ATTRIBUTED: ['PLANNING', 'NEEDS_REVIEW', 'ESCALATED'],
  NEEDS_REVIEW: ['ATTRIBUTING', 'PLANNING', 'ESCALATED'],
  PLANNING: ['AWAITING_APPROVAL', 'EXECUTING', 'NEEDS_REVIEW', 'ESCALATED'],
  AWAITING_APPROVAL: ['EXECUTING', 'NEEDS_REVIEW', 'ESCALATED'],
  EXECUTING: ['VERIFYING', 'ESCALATED', 'PLANNING'],
  VERIFYING: ['RESOLVED', 'PLANNING', 'ESCALATED'],
  RESOLVED: ['ATTRIBUTING'], // Reopened only (preserving original closure)
  ESCALATED: ['PLANNING', 'ATTRIBUTING'], // Human resumes ownership
};

export function canTransition(from: IncidentStatus, to: IncidentStatus): boolean {
  return ALLOWED_TRANSITIONS[from].includes(to);
}

export function assertTransition(incidentId: string, from: IncidentStatus, to: IncidentStatus): void {
  if (from === to) return;
  if (!canTransition(from, to)) {
    throw new DomainError(
      409,
      'INVALID_STATE_TRANSITION',
      `Transition from ${from} to ${to} is not valid for incident ${incidentId}`,
      `Incident ${incidentId} remains in ${from}. Allowed transitions: ${ALLOWED_TRANSITIONS[from].join(', ')}.`
    );
  }
}

export function getAllowedTransitions(from: IncidentStatus): readonly IncidentStatus[] {
  return ALLOWED_TRANSITIONS[from];
}
