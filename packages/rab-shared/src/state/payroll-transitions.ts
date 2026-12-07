import {
  PayrollPeriodStatus,
  PayrollPeriodStatusType,
  PayrollRecordStatus,
  PayrollRecordStatusType,
  PayrollRunStatus,
  PayrollRunStatusType,
} from '../types';
import { TransitionTable } from './assert-transition';

export const PAYROLL_RECORD_TRANSITIONS: TransitionTable<PayrollRecordStatusType> = {
  [PayrollRecordStatus.DRAFT]: [PayrollRecordStatus.PENDING_APPROVAL],
  [PayrollRecordStatus.PENDING_APPROVAL]: [PayrollRecordStatus.APPROVED, PayrollRecordStatus.REJECTED],
  [PayrollRecordStatus.APPROVED]: [PayrollRecordStatus.PROCESSING],
  [PayrollRecordStatus.PROCESSING]: [PayrollRecordStatus.PAID, PayrollRecordStatus.CORRECTED],
  [PayrollRecordStatus.PAID]: [PayrollRecordStatus.CORRECTED],
  [PayrollRecordStatus.REJECTED]: [PayrollRecordStatus.DRAFT],
  [PayrollRecordStatus.CORRECTED]: [],
};

export const PAYROLL_PERIOD_TRANSITIONS: TransitionTable<PayrollPeriodStatusType> = {
  [PayrollPeriodStatus.OPEN]: [PayrollPeriodStatus.LOCKED],
  [PayrollPeriodStatus.LOCKED]: [PayrollPeriodStatus.CLOSED, PayrollPeriodStatus.OPEN],
  [PayrollPeriodStatus.CLOSED]: [],
};

/**
 * payroll_run: `prepared` → `finalised`; `finalised` is terminal (a finalised run is locked: no reopening, no restamping).
 * Mirrored in the database by core.payroll_run_transition_guard() (PayrollRunTransitionGuard1786723500000), which refuses
 * every status change not listed here for every writer.
 */
export const PAYROLL_RUN_TRANSITIONS: TransitionTable<PayrollRunStatusType> = {
  [PayrollRunStatus.PREPARED]: [PayrollRunStatus.FINALISED],
  [PayrollRunStatus.FINALISED]: [],
};
