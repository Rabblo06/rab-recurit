import { isMaintenanceWindowScan, MAINTENANCE_WINDOW_SCAN_JOB_NAMES, maintenanceWindowIntervalMs } from './maintenance-window';
import { isOutboxDispatchScan } from './outbox-sweep';
import { SCAN_JOBS } from './scan-jobs';
import { ALIGNED_SCAN_JOB_NAMES, plannedScanJob } from '@rab/server/engine/worker-shared/business-scan-planning.contract';

/**
 * Perf step 7: the housekeeping scans share one maintenance window. Pins that the window holds housekeeping only — never a
 * business timer (offer expiry, approval cut-offs, check-in rules, payroll deadlines), never an outbox dispatcher — and that
 * a scan in it never runs more often than its own interval.
 */
describe('perf step 7: the maintenance window', () => {
  it('holds exactly the five housekeeping scans, each a real scan in the registry', () => {
    expect([...MAINTENANCE_WINDOW_SCAN_JOB_NAMES].sort()).toEqual([
      'account-invite-cleanup',
      'daily-retention',
      'login-handoff-cleanup',
      'storage-cleanup',
      'workspace-provisioning-health',
    ]);
    const names = new Set(SCAN_JOBS.map((d) => d.jobName));
    for (const name of MAINTENANCE_WINDOW_SCAN_JOB_NAMES) expect(names.has(name)).toBe(true);
    expect(Object.isFrozen(MAINTENANCE_WINDOW_SCAN_JOB_NAMES)).toBe(true);
  });

  it('never holds a business timer, an already-aligned business scan or an outbox dispatcher', () => {
    const timeCritical = ['offer-expiry', 'manager-confirmation-timeout', 'replacement-staff', 'shift-monitor', 'attendance-monitor', 'late-clock-in', 'shift-cancellation-followup', 'shift-report-scheduler', 'final-timesheet', 'payroll-period-attention', 'staff-document-expiry', 'shift-scan-combined', 'ai-stale-turn-sweep'];
    for (const def of SCAN_JOBS) {
      if (!isMaintenanceWindowScan(def)) continue;
      expect(timeCritical).not.toContain(def.jobName);
      expect(plannedScanJob(def.jobName)).toBeFalsy();
      expect(ALIGNED_SCAN_JOB_NAMES).not.toContain(def.jobName);
      expect(isOutboxDispatchScan(def)).toBe(false);
    }
    for (const name of timeCritical) expect(isMaintenanceWindowScan({ jobName: name })).toBe(false);
  });

  it('an interval is rounded UP to whole windows: never more often than before', () => {
    const W = 1_800_000;
    expect(maintenanceWindowIntervalMs(900_000, W)).toBe(1_800_000);
    expect(maintenanceWindowIntervalMs(15 * 60_000, W)).toBe(1_800_000);
    expect(maintenanceWindowIntervalMs(1_800_000, W)).toBe(1_800_000);
    expect(maintenanceWindowIntervalMs(1_800_001, W)).toBe(3_600_000);
    expect(maintenanceWindowIntervalMs(86_400_000, W)).toBe(86_400_000);
    expect(maintenanceWindowIntervalMs(86_400_000, 3_600_000)).toBe(86_400_000);
    for (const own of [1, 60_000, 900_000, 1_800_000, 2_000_000, 86_400_000]) {
      for (const w of [900_000, 1_800_000, 3_600_000]) {
        const v = maintenanceWindowIntervalMs(own, w);
        expect(v % w).toBe(0);
        expect(v).toBeGreaterThanOrEqual(own);
        expect(v - own).toBeLessThan(w);
      }
    }
  });

  it('fails closed on a bad interval or window', () => {
    for (const [own, w] of [[0, 1_800_000], [-1, 1_800_000], [1.5, 1_800_000], [Number.NaN, 1_800_000], [900_000, 0], [900_000, -5], [900_000, 0.5]] as const) {
      expect(() => maintenanceWindowIntervalMs(own, w)).toThrow(/maintenance window/);
    }
  });
});
