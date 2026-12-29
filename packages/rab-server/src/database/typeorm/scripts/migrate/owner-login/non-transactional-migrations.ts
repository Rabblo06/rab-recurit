/**
 * The `transaction = false` migrations (M0: the runner comment said six). + the index fix (2026-11-06): 1786721440000 and
 * 1786721450000 (CREATE INDEX CONCURRENTLY; a failed build leaves an INVALID index that their re-run drops). + Phase X U-1
 * (SU-03 / XD-04, 2026-11-11): 1786721430000 WorkspaceGrantParityGuards, which commits one transaction per workspace schema
 * and so may keep part of its work after a failure. + the M9 load-test index fix (2026-11-21): 1786724310000 LoadTestListIndexes
 * (CREATE INDEX CONCURRENTLY, the same INVALID-retry handling). + backend speed Step 1 (2026-12-17): 1786724340000
 * RefreshTokenLiveFamilyIndex (CREATE INDEX CONCURRENTLY, the same handling). + backend speed sweep SW-7 (2026-12-18):
 * 1786724350000 NotificationUnreadUserIndex (CREATE INDEX CONCURRENTLY, the same handling). + BUG-009 (2026-12-22):
 * 1786724410000 AuditLogOrganisationRestrict (swaps the audit_log → organisation foreign key NOT VALID, commits, then
 * VALIDATEs in a second step so the full-table check never holds the short ACCESS EXCLUSIVE lock; re-runnable). + BUG-015
 * (2026-12-27): 1786724520000 AttendancePayrollOrganisationRestrict (the same swap-then-VALIDATE for the 16 attendance and
 * payroll → organisation foreign keys, one table at a time; re-runnable). + Phase D-1
 * retention (2026-12-27, SQL-REVIEW §93.0): 1786724550000 RetentionIndexes (CREATE INDEX CONCURRENTLY, the same INVALID-retry
 * handling). The spec (release-floor.spec.ts)
 * derives this list from the migration
 * sources and compares. Moved here from the retired upgrade-failure-policy.ts (OWNER-DB-ULTIMATE Part B3: a failed migration
 * always refuses, so no serve decision depends on it any more; it documents which failures can leave partial DDL).
 */
export const NON_TRANSACTIONAL_MIGRATIONS: readonly number[] = [
  1786676100000, 1786719810000, 1786719920000, 1786719950000, 1786720110000, 1786721090000, 1786721320000, 1786721430000, 1786721440000,
  1786721450000, 1786724310000, 1786724340000, 1786724350000, 1786724410000, 1786724520000, 1786724550000,
];
