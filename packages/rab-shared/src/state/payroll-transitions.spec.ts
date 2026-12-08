import { PayrollAdjustmentStatus, PayrollPeriodStatus, PayrollRecordStatus, PayrollRunStatus } from '../types';
import { assertTransition } from './assert-transition';
import { InvalidTransitionError } from './invalid-transition-error';
import { PAYROLL_ADJUSTMENT_TRANSITIONS, PAYROLL_PERIOD_TRANSITIONS, PAYROLL_RECORD_TRANSITIONS, PAYROLL_RUN_TRANSITIONS } from './payroll-transitions';
import { expectExhaustiveTransitionTable } from './test-helpers';

describe('PAYROLL_RECORD_TRANSITIONS', () => {
  it('exhaustively matches the documented table (§1.1)', () => {
    expectExhaustiveTransitionTable(PAYROLL_RECORD_TRANSITIONS, Object.values(PayrollRecordStatus));
  });

  it('corrected is terminal', () => {
    expect(PAYROLL_RECORD_TRANSITIONS[PayrollRecordStatus.CORRECTED]).toEqual([]);
  });

  it('a rejected record returns to draft, not straight back to pending', () => {
    expect(PAYROLL_RECORD_TRANSITIONS[PayrollRecordStatus.REJECTED]).toEqual([PayrollRecordStatus.DRAFT]);
  });
});

describe('PAYROLL_PERIOD_TRANSITIONS', () => {
  it('exhaustively matches the documented table', () => {
    expectExhaustiveTransitionTable(PAYROLL_PERIOD_TRANSITIONS, Object.values(PayrollPeriodStatus));
  });

  it('closed is terminal', () => {
    expect(PAYROLL_PERIOD_TRANSITIONS[PayrollPeriodStatus.CLOSED]).toEqual([]);
  });
});

describe('PAYROLL_ADJUSTMENT_TRANSITIONS', () => {
  it('exhaustively matches the documented table (owner decision 3)', () => {
    expectExhaustiveTransitionTable(PAYROLL_ADJUSTMENT_TRANSITIONS, Object.values(PayrollAdjustmentStatus));
  });

  it('both decisions are terminal: an approved or rejected adjustment never changes again', () => {
    expect(PAYROLL_ADJUSTMENT_TRANSITIONS[PayrollAdjustmentStatus.APPROVED]).toEqual([]);
    expect(PAYROLL_ADJUSTMENT_TRANSITIONS[PayrollAdjustmentStatus.REJECTED]).toEqual([]);
  });

  it('a rejected adjustment can never become approved (no reopen edge)', () => {
    expect(PAYROLL_ADJUSTMENT_TRANSITIONS[PayrollAdjustmentStatus.REJECTED]).not.toContain(PayrollAdjustmentStatus.APPROVED);
  });
});

describe('PAYROLL_RUN_TRANSITIONS', () => {
  it('exhaustively matches the database guard (core.payroll_run_transition_guard)', () => {
    expectExhaustiveTransitionTable(PAYROLL_RUN_TRANSITIONS, Object.values(PayrollRunStatus));
    expect(PAYROLL_RUN_TRANSITIONS).toEqual({ prepared: ['finalised'], finalised: [] });
  });

  it('finalised is terminal: a finalised run can never be reopened (409)', () => {
    expect(() => assertTransition(PAYROLL_RUN_TRANSITIONS, PayrollRunStatus.FINALISED, PayrollRunStatus.PREPARED)).toThrow(InvalidTransitionError);
    expect(() => assertTransition(PAYROLL_RUN_TRANSITIONS, PayrollRunStatus.FINALISED, PayrollRunStatus.FINALISED)).toThrow(InvalidTransitionError);
    expect(() => assertTransition(PAYROLL_RUN_TRANSITIONS, 'paid' as never, PayrollRunStatus.FINALISED)).toThrow(InvalidTransitionError);
    expect(() => assertTransition(PAYROLL_RUN_TRANSITIONS, PayrollRunStatus.PREPARED, PayrollRunStatus.FINALISED)).not.toThrow();
  });
});
