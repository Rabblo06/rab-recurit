export const PayrollRecordStatus = {
  DRAFT: 'draft',
  PENDING_APPROVAL: 'pending_approval',
  APPROVED: 'approved',
  PROCESSING: 'processing',
  PAID: 'paid',
  REJECTED: 'rejected',
  CORRECTED: 'corrected',
} as const;

export type PayrollRecordStatusType =
  (typeof PayrollRecordStatus)[keyof typeof PayrollRecordStatus];

export const PayrollPeriodStatus = {
  OPEN: 'open',
  LOCKED: 'locked',
  CLOSED: 'closed',
} as const;

export type PayrollPeriodStatusType =
  (typeof PayrollPeriodStatus)[keyof typeof PayrollPeriodStatus];

/**
 * A payroll run (owner decisions 2026-10-21): `prepared` (lines may still be appended) → `finalised` (locked, terminal).
 * The database CHECK `payroll_run_status_check` allows exactly these two values.
 */
export const PayrollRunStatus = {
  PREPARED: 'prepared',
  FINALISED: 'finalised',
} as const;

export type PayrollRunStatusType =
  (typeof PayrollRunStatus)[keyof typeof PayrollRunStatus];
