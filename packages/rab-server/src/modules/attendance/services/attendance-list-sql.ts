import type { EntityManager } from 'typeorm';

import { businessTables } from '../../../engine/core-modules/tenant/business-tables';
import { effectiveRoleSql, staffRoleJoinSql } from '../../scheduling/utils/staff-role';

/**
 * `GET /attendance` (manager list, `AttendanceService.list`): the statements, kept as code constants so the service and its
 * query-shape test (attendance-list-query-shape.integration.spec.ts) compose the same fragments.
 *
 * Why the effective role is a per-row check here and not `JOIN job_role jr ON jr.id = COALESCE(ssr.job_role_id, s.job_role_id)`
 * (measured locally, 4,797 attendance rows, internal manager, runtime login under RLS; see the PR):
 *   PostgreSQL has no statistics for a join on a COALESCE expression, so it guessed that about 0.5 % of the rows survive
 *   that join (28 rows estimated, 4,797 real). On that estimate it picked a nested loop that compared every
 *   core."user" row with every attendance row (9.6 million comparisons, ~0.9 s) for the page, and again for the page-1
 *   count. `(SELECT jr.id ... ) IS NOT NULL` keeps exactly the same rows (job_role.id is the primary key, so the inner join
 *   matched at most one row; it dropped a row only when its role is missing or hidden by job_role's RLS, and so does this
 *   check), but the planner treats it as an ordinary filter that keeps nearly every row: 2,800 estimated, and it probes
 *   user_pkey once per staff profile instead.
 *
 * Every other join is unchanged and stays an inner join, so each joined table's RLS policy (staff_profile, user, shift,
 * venue, shift_assignment, shift_staff_role) still narrows the row set exactly as before. The count and the page share
 * this one FROM, so the page-1 total is exactly the number of rows the pages walk. (The former count skipped
 * shift_assignment and keyed shift_staff_role on the attendance row's own shift/staff columns; attendance.shift_assignment_id
 * is a NOT NULL same-workspace foreign key, so the total can only drop where the old count included a row the page itself
 * could never return.)
 */
export function attendanceListFromSql(manager: EntityManager): string {
  const t = businessTables(manager);
  // sql-injection-reviewed: code-constant SQL fragment; table names come from businessTables() (validated, quoted) and the aliases are literals.
  return `FROM ${t.attendance} a
    JOIN ${t.shift_assignment} sa ON sa.id = a.shift_assignment_id
    JOIN ${t.shift} s ON s.id = a.shift_id
    JOIN ${t.venue} v ON v.id = s.venue_id
    ${staffRoleJoinSql('sa')}
    JOIN ${t.staff_profile} sp ON sp.id = a.staff_profile_id
    JOIN core."user" u ON u.id = sp.user_id`;
}

/** The inner join to the effective job role, as a per-row condition (see above). Always the LAST condition of the WHERE. */
export function attendanceListRoleVisibleSql(manager: EntityManager): string {
  const t = businessTables(manager);
  // sql-injection-reviewed: code-constant SQL fragment; the table name comes from businessTables() and the aliases are literals.
  return `(SELECT jr.id FROM ${t.job_role} jr WHERE jr.id = ${effectiveRoleSql('s')}) IS NOT NULL`;
}

/** Page 1 only (owner decision 60): the exact total of the rows the pages walk. `where` starts with `WHERE `. */
export function attendanceListCountSql(manager: EntityManager, where: string): string {
  // sql-injection-reviewed: code-constant SQL; `where` is assembled by the service from literal fragments and $n placeholders only.
  return `SELECT count(*)::int AS count ${attendanceListFromSql(manager)} ${where}`;
}

/** The page's attendance ids, in the requested order (one extra row tells `hasMore`). Order and limit come from the service. */
export function attendanceListKeysSql(manager: EntityManager, where: string, orderBy: string, limitParam: string, offsetParam: string): string {
  // sql-injection-reviewed: code-constant SQL; `where`/`orderBy` are assembled by the service from literal fragments, allow-listed columns and $n placeholders only.
  return `SELECT a.id ${attendanceListFromSql(manager)} ${where} ORDER BY ${orderBy} LIMIT ${limitParam} OFFSET ${offsetParam}`;
}

/**
 * The summary row of each page id, in page order: a fenced (OFFSET 0) LATERAL per id is one primary-key lookup each,
 * whatever the planner estimates (the same two steps as `listMyHistory` and `OfferService.listMine`). `summarySelect` is
 * ATTENDANCE_SUMMARY_SELECT; `scopeCondition` is the caller's read scope again (defence in depth: the ids already came
 * from the scoped statement in this same transaction). $1 is the id array.
 */
export function attendanceListHydrateSql(summarySelect: string, scopeCondition: string): string {
  // sql-injection-reviewed: code-constant SQL; summarySelect is a module constant and scopeCondition a literal fragment with $n placeholders.
  return `SELECT x.* FROM unnest($1::uuid[]) WITH ORDINALITY AS k(id, ord)
    CROSS JOIN LATERAL (${summarySelect} WHERE a.id = k.id AND ${scopeCondition} OFFSET 0) x
   ORDER BY k.ord`;
}
