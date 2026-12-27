/**
 * Own-email change (owner H103 / §R.7, 27 Dec 2026, like Twenty `updateUserEmail`): the SQL of migration
 * OrganisationSelfEmailChangeRoles1786724700000 (SQL draft TW-12, option A) and the runtime statements of
 * OwnEmailChangeService, in one place so the reviewed text is the text that runs.
 *
 * NOT APPROVED YET: this text is the draft in plan-docs/tw-be-SQL-DRAFT.md TW-12 (SQL-REVIEW §121). The PR stays a draft
 * until the owner approves it exactly as written.
 */

/** The member kinds the setting can name. `manager` = any Manager profile (CEO, Internal, Venue); `staff` = a staff member. */
export const SELF_EMAIL_CHANGE_ROLES = Object.freeze(['manager', 'staff'] as const);
export type SelfEmailChangeRole = (typeof SELF_EMAIL_CHANGE_ROLES)[number];

export const ORGANISATION_SELF_EMAIL_CHANGE_ROLES_UP_SQL: readonly string[] = Object.freeze([
  `ALTER TABLE core.organisation
  ADD COLUMN self_email_change_roles text[] NOT NULL DEFAULT ARRAY['manager']::text[],
  ADD CONSTRAINT organisation_self_email_change_roles_known
    CHECK (self_email_change_roles <@ ARRAY['manager', 'staff']::text[])`,
  `COMMENT ON COLUMN core.organisation.self_email_change_roles IS
  'Owner H103 (27 Dec 2026, like Twenty editableProfileFields): which members may change their own sign-in email. manager = any Manager profile (CEO, Internal, Venue); staff = a staff member. Default managers only. Changed by the CEO or a platform admin; audited.'`,
]);

/** Post-condition (read-only catalog): the column exists as reviewed and the runtime role can read and update it. */
export const ORGANISATION_SELF_EMAIL_CHANGE_ROLES_STATE_SQL = `
SELECT a.atttypid = 'pg_catalog._text'::pg_catalog.regtype AS is_text_array,
       a.attnotnull AS not_null,
       pg_catalog.pg_get_expr(d.adbin, d.adrelid) AS default_expr,
       EXISTS (SELECT 1 FROM pg_catalog.pg_constraint k
                WHERE k.conrelid = c.oid AND k.conname = 'organisation_self_email_change_roles_known' AND k.contype = 'c') AS has_check,
       pg_catalog.has_column_privilege('crewflow_app', 'core.organisation', 'self_email_change_roles', 'SELECT') AS app_select,
       pg_catalog.has_column_privilege('crewflow_app', 'core.organisation', 'self_email_change_roles', 'UPDATE') AS app_update,
       c.relrowsecurity AS rls,
       c.relforcerowsecurity AS force
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attname = 'self_email_change_roles' AND NOT a.attisdropped
  LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = c.oid AND d.adnum = a.attnum
 WHERE c.oid = 'core.organisation'::pg_catalog.regclass`;

export interface OrganisationSelfEmailChangeRolesState {
  is_text_array: boolean;
  not_null: boolean;
  default_expr: string | null;
  has_check: boolean;
  app_select: boolean;
  app_update: boolean;
  rls: boolean;
  force: boolean;
}

export function organisationSelfEmailChangeRolesProblems(row: OrganisationSelfEmailChangeRolesState | undefined): string[] {
  if (!row) return ['core.organisation.self_email_change_roles: missing'];
  const problems: string[] = [];
  if (row.is_text_array !== true) problems.push('self_email_change_roles is not text[]');
  if (row.not_null !== true) problems.push('self_email_change_roles is nullable');
  if (row.default_expr !== "ARRAY['manager'::text]") problems.push(`self_email_change_roles default is ${JSON.stringify(row.default_expr)}, expected ARRAY['manager'::text]`);
  if (row.has_check !== true) problems.push('organisation_self_email_change_roles_known CHECK is missing');
  // No grant is issued: the existing table-level privileges must already cover the column (else back to the owner).
  if (row.app_select !== true) problems.push('crewflow_app cannot SELECT self_email_change_roles (a grant would be needed: back to the owner)');
  if (row.app_update !== true) problems.push('crewflow_app cannot UPDATE self_email_change_roles (a grant would be needed: back to the owner)');
  if (row.rls !== true || row.force !== true) problems.push('core.organisation lost ENABLE/FORCE ROW LEVEL SECURITY');
  return problems;
}

/** down() refuses, always: dropping the column deletes every organisation's setting, and no migration identity can count them (FORCE). */
export const ORGANISATION_SELF_EMAIL_CHANGE_ROLES_DOWN_REFUSAL =
  "refusing down(): dropping core.organisation.self_email_change_roles would delete organisations' own-email settings. Nothing was changed.";

// ── Runtime (TW-12 R1–R4), always inside the caller's own tenant context ─────────────────────────────────────────────
/** R1: the bound organisation's setting (organisation_self policy: only the caller's own organisation is visible). */
export const SELF_EMAIL_CHANGE_ROLES_READ_SQL = 'SELECT self_email_change_roles FROM core.organisation WHERE id = core.current_org()';
/** R2: owner 04:30 / Twenty countUserWorkspaces > 1 (workspace_membership is FORCE; the member sees their own rows). */
export const OWN_WORKSPACE_MEMBERSHIP_COUNT_SQL = 'SELECT count(*)::int AS n FROM core.workspace_membership WHERE user_id = $1';
/** R3: one open request per user — supersede the older one, then insert (1 hour, like Twenty EMAIL_VERIFICATION_TOKEN_EXPIRES_IN). */
export const OWN_EMAIL_CHANGE_SUPERSEDE_SQL = `UPDATE core.email_change_request SET cancelled_at = now(), cancel_reason = 'superseded'
 WHERE user_id = $1 AND confirmed_at IS NULL AND cancelled_at IS NULL`;
export const OWN_EMAIL_CHANGE_INSERT_SQL = `INSERT INTO core.email_change_request (organisation_id, user_id, new_email, token_hash, requested_by, expires_at)
VALUES ($1, $2, $3, $4, $2, now() + interval '1 hour')
RETURNING expires_at`;
/** R4: the caller's own open request (GET /profile, resend). */
export const OWN_EMAIL_CHANGE_PENDING_SQL = `SELECT id, new_email, expires_at FROM core.email_change_request
 WHERE user_id = $1 AND confirmed_at IS NULL AND cancelled_at IS NULL AND expires_at > now()`;
/** Resend: a fresh token on the same open request, for one more hour (the old link stops working). */
export const OWN_EMAIL_CHANGE_RESEND_SQL = `UPDATE core.email_change_request SET token_hash = $2, expires_at = now() + interval '1 hour'
 WHERE id = $1 AND user_id = $3 AND confirmed_at IS NULL AND cancelled_at IS NULL AND expires_at > now()
RETURNING new_email, expires_at`;
