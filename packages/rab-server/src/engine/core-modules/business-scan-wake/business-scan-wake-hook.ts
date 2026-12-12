import type { EntityManager } from 'typeorm';

/**
 * Idle-quiet B2: the ONE entry point `AuditService.record` calls after each audit insert, so a committed write that can
 * bring a business scan's next due time nearer wakes that scan (business-scan-planning.contract.ts, BUSINESS_SCAN_WAKES).
 * Process-wide, like audit-event-shipping.ts: the enabled BusinessScanWakeService of this process registers itself; with
 * planning off (interval mode, combined shift scans, WORKER_BUSINESS_SCAN_PLANNING=off) nothing is registered and the call
 * does nothing.
 *
 * NEVER throws and never awaits Redis: a wake problem cannot block, slow or roll back the audited write (the fallback tick
 * then sees the change).
 */
export interface BusinessScanWaker {
  afterCommit(manager: EntityManager, action: string): boolean;
}

let current: BusinessScanWaker | null = null;

export function registerBusinessScanWaker(waker: BusinessScanWaker): void {
  current = waker;
}

export function unregisterBusinessScanWaker(waker: BusinessScanWaker): void {
  if (current === waker) current = null;
}

/** Test seam only. */
export function currentBusinessScanWakerForTests(): BusinessScanWaker | null {
  return current;
}

/** Wakes the scans `action` feeds, after `manager`'s outermost commit. True when registered. Never throws. */
export function wakeBusinessScansAfterCommit(manager: EntityManager, action: string): boolean {
  try {
    return current?.afterCommit(manager, action) ?? false;
  } catch {
    return false;
  }
}
