import { EntityManager } from 'typeorm';

/**
 * Admin sign-in like Twenty, PR 4: "is this user the CEO of this organisation?", for the two CEO-only actions (the
 * organisation's "Require two-factor" switch, and issuing a member's one-time recovery code). Twenty gates both with
 * its SECURITY workspace permission; Crewflow has no such flag, and `settings.edit` is deliberately NOT held by the CEO
 * (W6-E2E-04), so the route guard is a read flag and THIS is the layer-2 check, run in the caller's transaction.
 *
 * Both must hold (fail closed):
 *  1. a live CEO manager profile in the organisation (`manager_profile.type = 'ceo'`, not archived) — the same
 *     definition `core.ai_settings_writer()` uses for the other CEO-only settings;
 *  2. the role key `ceo` held in that organisation (`core.user_role` → `core.role`).
 * An archived profile, a profile without the role, or the role without the profile all answer false. Runs under RLS
 * as `crewflow_app` with the caller's organisation bound, so another organisation's rows are invisible (false).
 * New runtime SQL: recorded verbatim in plan-docs/tw-be-SQL-DRAFT.md (TW-7) for the owner's review with H68.
 */
export const ORGANISATION_CEO_CHECK_SQL = `SELECT
  EXISTS (
    SELECT 1 FROM core.manager_profile mp
     WHERE mp.user_id = $1 AND mp.organisation_id = $2 AND mp.type = 'ceo' AND mp.archived_at IS NULL
  )
  AND EXISTS (
    SELECT 1 FROM core.user_role ur
      JOIN core.role r ON r.id = ur.role_id
     WHERE ur.user_id = $1 AND r.organisation_id = $2 AND r.key = 'ceo'
  ) AS is_ceo`;

export async function isOrganisationCeoTx(manager: EntityManager, userId: string, organisationId: string): Promise<boolean> {
  const [row] = await manager.query<Array<{ is_ceo: boolean }>>(ORGANISATION_CEO_CHECK_SQL, [userId, organisationId]);
  return row?.is_ceo === true;
}
