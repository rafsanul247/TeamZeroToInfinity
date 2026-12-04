import type {
  ApprovalState as ContractApprovalState,
  AutonomyLevel as ContractAutonomyLevel,
  BudgetingMethod as ContractBudgetingMethod,
  ChangeSource as ContractChangeSource,
  IdempotencyClass as ContractIdempotencyClass,
  IncidentStatus as ContractIncidentStatus,
  LadderLevel as ContractLadderLevel,
  ProcessingState as ContractProcessingState,
  SeverityLevel as ContractSeverityLevel,
} from '@cha-bagan/contracts';
import type {
  ApprovalState,
  AutonomyLevel,
  BudgetingMethod,
  ChangeSource,
  IdempotencyClass,
  IncidentStatus,
  LadderLevel,
  ProcessingState,
  SeverityLevel,
} from '../../core/types.js';

// Compile-time assertions guaranteeing @cha-bagan/contracts cannot drift from core/types.ts
type AssertAssignable<To, _From extends To> = true;

export const _checkIncidentStatus: AssertAssignable<IncidentStatus, ContractIncidentStatus> = true;
export const _checkIncidentStatusRev: AssertAssignable<ContractIncidentStatus, IncidentStatus> = true;
export const _checkProcessingState: AssertAssignable<ProcessingState, ContractProcessingState> = true;
export const _checkSeverityLevel: AssertAssignable<SeverityLevel, ContractSeverityLevel> = true;
export const _checkAutonomyLevel: AssertAssignable<AutonomyLevel, ContractAutonomyLevel> = true;
export const _checkLadderLevel: AssertAssignable<LadderLevel, ContractLadderLevel> = true;
export const _checkIdempotencyClass: AssertAssignable<IdempotencyClass, ContractIdempotencyClass> = true;
export const _checkApprovalState: AssertAssignable<ApprovalState, ContractApprovalState> = true;
export const _checkChangeSource: AssertAssignable<ChangeSource, ContractChangeSource> = true;
export const _checkBudgetingMethod: AssertAssignable<BudgetingMethod, ContractBudgetingMethod> = true;
