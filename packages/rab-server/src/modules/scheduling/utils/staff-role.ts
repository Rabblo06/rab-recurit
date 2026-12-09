import { ConflictException } from '@nestjs/common';
import { EntityManager, Raw } from 'typeorm';

import { ShiftStaffRole } from '../entities/shift-staff-role.entity';

/**
 * Per-person request roles (core.shift_staff_role, migration ShiftPartyAndStaffRole1786722410000). A row exists only when a
 * requested person's role DIFFERS from the shift's own role; the effective role of the person's request row and of their
 * assignment is COALESCE(row.job_role_id, shift.job_role_id). These helpers are the one place that rule is written.
 *
 * SQL joins: `staffRoleJoinSql('sa')` LEFT JOINs the row for an assignment alias `sa` (shift_id, staff_profile_id), and
 * `effectiveRoleSql('s')` is the COALESCE. core.shift_staff_role is always schema-qualified (a core table, never a workspace
 * one), and RLS (tenant: organisation AND workspace) applies to it like to the parent rows it is joined to.
 */
export const STAFF_ROLE_ALIAS = 'ssr';

/** LEFT JOIN of the per-person role for the row alias `rowAlias` (any alias with shift_id and staff_profile_id columns). */
export function staffRoleJoinSql(rowAlias: string): string {
  // sql-injection-reviewed: rowAlias is a literal alias chosen by the calling code; the table name is a constant.
  return `LEFT JOIN core.shift_staff_role ${STAFF_ROLE_ALIAS} ON ${STAFF_ROLE_ALIAS}.shift_id = ${rowAlias}.shift_id AND ${STAFF_ROLE_ALIAS}.staff_profile_id = ${rowAlias}.staff_profile_id`;
}

/** The effective job role id: the per-person role when present, else the shift's (`shiftAlias.job_role_id`). */
export function effectiveRoleSql(shiftAlias: string): string {
  // sql-injection-reviewed: shiftAlias is a literal alias chosen by the calling code.
  return `COALESCE(${STAFF_ROLE_ALIAS}.job_role_id, ${shiftAlias}.job_role_id)`;
}

/**
 * The effective role of one person on a shift. The row is bound to the session's organisation AND workspace in the query
 * itself (`core.current_org()` / `core.current_workspace()`), as defence in depth on top of the table's FORCE RLS, matching
 * the other lookups of resolveSeatPayRate (the ids come from the locked seat, never the client).
 */
export async function effectiveStaffRole(manager: EntityManager, shift: { id: string; jobRoleId: string }, staffProfileId: string): Promise<string> {
  const row = await manager.findOne(ShiftStaffRole, {
    where: {
      shiftId: shift.id,
      staffProfileId,
      // sql-injection-reviewed: `alias` is TypeORM's own column alias; the right-hand side is a constant function call.
      organisationId: Raw((alias) => `${alias} = core.current_org()`),
      // sql-injection-reviewed: `alias` is TypeORM's own column alias; the right-hand side is a constant function call.
      workspaceId: Raw((alias) => `${alias} = core.current_workspace()`),
    },
  });
  return row?.jobRoleId ?? shift.jobRoleId;
}

/** Stable `body.code` of the 409 refusing to offer or confirm a per-person role that has no pay rate (owner decision 39). */
export const REQUEST_ROLE_UNPRICED = 'REQUEST_ROLE_UNPRICED';

/** Owner decision 39 ("never a £0 rate"), applied to per-person request roles only: the one refusal both send and confirm use. */
export function requestRoleUnpricedError(): ConflictException {
  return new ConflictException({
    statusCode: 409,
    code: REQUEST_ROLE_UNPRICED,
    message: "This person's requested role has no pay rate yet. Set a venue rate or a default rate for that role, then try again.",
  });
}
