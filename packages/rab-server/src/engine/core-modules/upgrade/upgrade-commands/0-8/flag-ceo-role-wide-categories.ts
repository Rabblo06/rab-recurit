import { organisationCommand, OrganisationStepRefused } from '../organisation-upgrade-command';

/**
 * Owner decision 2026-12-09 (§76a, Q5): give every EXISTING organisation's system `ceo` role its role-wide categories
 * {settings, ai}. The migration RoleWideCategories1786724250000 holds the DDL, CHECKs, guard trigger, function and catalogue
 * values and changes no existing role; new CEO roles get the categories from the guard trigger. Owner rule: a step that changes
 * existing roles is a per-organisation upgrade command, never a migration loop.
 *
 * Built on Agent 4's per-organisation helper (organisation-upgrade-command.ts). The organisation command runner does the rest:
 * it enumerates organisations through core.worker_list_organisations (so an organisation with no workspace, decision 101, is
 * covered), runs this body once per organisation in its own transaction as crewflow (the role the guard trigger
 * role_wide_categories_guard requires: every other role, the runtime login included, is refused with 42501), with
 * `rab.organisation_id` bound and no workspace or user, refuses a write outside `writes`, records each organisation in
 * core.upgrade_organisation_step (a failed organisation is held back on its own and retried at the next start), logs one line
 * per organisation and runs it with `dryRun: true` for `upgrade --dry-run`.
 *
 * The body, for one organisation:
 *   - inspect: how many CEO roles, how many with NO category yet. Zero to flag = "already set, skipped" (idempotent);
 *   - dry run: report what would change, write nothing;
 *   - apply: set {settings, ai} on CEO roles that have no category (never narrows a role that has any: a later decision is
 *     never undone by a retry); the trigger bumps permission_version by +1 per role;
 *   - post-check: no CEO role of this organisation left without categories, else OrganisationStepRefused('UNFLAGGED').
 *
 * This command changes no CEO's effective permissions today: the three role-wide keys (settings.view, ai.use,
 * ai.agents.manage) are explicit grants of the CEO role already. It only makes FUTURE keys of those categories reach them.
 *
 * Registered in the 0.8.0 INSTANCE list (UPGRADE_COMMANDS_0_8, after CeoExplicitManagerManageGrant and
 * StaffDocumentPermissionsBackfill) and pinned in PUBLISHED_VERSION_STEPS as '0.8.0_FlagCeoRoleWideCategories_1786724260000'.
 * The organisation runner hands the body statement rows only (statementRows), never a TypeORM [rows, rowCount] tuple.
 */
export const FLAG_CEO_ROLE_WIDE_CATEGORIES_NAME = 'FlagCeoRoleWideCategories';
export const FLAG_CEO_ROLE_WIDE_CATEGORIES_TIMESTAMP = 1786724260000;

/** Every statement carries an explicit `organisation_id = $1` (RLS is the second layer); every value is bound. */
export const FLAG_CEO_INSPECT_SQL = `SELECT count(*)::int AS ceo_roles,
       count(*) FILTER (WHERE cardinality(role_wide_categories) = 0)::int AS to_flag
  FROM core.role
 WHERE organisation_id = $1::uuid AND is_system AND workspace_id IS NULL AND key = 'ceo'`;
export const FLAG_CEO_APPLY_SQL = `UPDATE core.role
   SET role_wide_categories = ARRAY['settings', 'ai']::text[]
 WHERE organisation_id = $1::uuid AND is_system AND workspace_id IS NULL AND key = 'ceo'
   AND cardinality(role_wide_categories) = 0
RETURNING id`;
export const FLAG_CEO_POSTCHECK_SQL = `SELECT count(*)::int AS unflagged
  FROM core.role
 WHERE organisation_id = $1::uuid AND is_system AND workspace_id IS NULL AND key = 'ceo'
   AND cardinality(role_wide_categories) = 0`;

export const FLAG_CEO_ROLE_WIDE_CATEGORIES = organisationCommand({
  name: FLAG_CEO_ROLE_WIDE_CATEGORIES_NAME,
  timestamp: FLAG_CEO_ROLE_WIDE_CATEGORIES_TIMESTAMP,
  writes: ['role'],
  runOnOrganisation: async ({ query, organisationId, dryRun }) => {
    const [inspect] = (await query(FLAG_CEO_INSPECT_SQL, [organisationId])) as Array<{ ceo_roles: number; to_flag: number }>;
    const ceoRoles = Number(inspect?.ceo_roles ?? 0);
    const toFlag = Number(inspect?.to_flag ?? 0);
    if (toFlag === 0) return { changed: 0, summary: `ceo_roles=${ceoRoles} already set, skipped` };
    if (dryRun) return { changed: toFlag, summary: `ceo_roles=${ceoRoles} to_flag=${toFlag} (dry run)` };
    const flagged = ((await query(FLAG_CEO_APPLY_SQL, [organisationId])) as unknown[]).length;
    const [post] = (await query(FLAG_CEO_POSTCHECK_SQL, [organisationId])) as Array<{ unflagged: number }>;
    const unflagged = Number(post?.unflagged ?? -1);
    if (unflagged !== 0) {
      throw new OrganisationStepRefused('UNFLAGGED', `flag CEO role-wide categories: ${unflagged} CEO role(s) still without categories after the update`);
    }
    return { changed: flagged, summary: `ceo_roles=${ceoRoles} flagged=${flagged}` };
  },
});
