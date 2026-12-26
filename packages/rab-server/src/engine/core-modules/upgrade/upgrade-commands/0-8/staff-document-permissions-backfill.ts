import { SystemRoleGrantCommand, systemRoleGrantCommand } from '../system-role-grants';

/**
 * Release 0.8.0, ORGANISATION command (§75, owner-approved 2026-12-09, runner extension the same day; replaces the draft
 * migration of the same name): the staff-document grants StaffDocumentPermissions1786722310000 (0.7.0) meant to give the
 * system roles of every EXISTING organisation. That migration looped `SELECT id FROM core.organisation` with no tenant
 * context; the table is FORCE RLS (owner rab_secure_owner), so the loop ran zero times in every layout and its unscoped
 * post-condition passed vacuously (proven on the D100 upgrade database: all 6 organisations lacked the grants after 0.7.0).
 * Organisations created since 0.7.0 already hold them (ROLE_DEFS / STAFF_ROLE_PERMISSIONS), so for them this adds nothing.
 *
 *   manager: staff_document.view, staff_document.manage, staff_document.configure
 *   staff:   staff_document.own
 *
 * The defaults are StaffDocumentPermissions1786722310000's (its OWNER DECISION note: the lane's proposal); ceo, venue_manager,
 * workspace and custom roles get nothing. Mechanics and per-organisation summary: system-role-grants.ts; the per-organisation
 * transaction, state, hold-back and dry run: ../organisation-command-runner.ts. An instance step, so it runs after every
 * 0.8.0 migration and before 0.8.0's workspace commands; it touches core tables only.
 */
export const STAFF_DOCUMENT_PERMISSIONS_BACKFILL_TIMESTAMP = 1786724200000;

export const STAFF_DOCUMENT_PERMISSIONS_BACKFILL: SystemRoleGrantCommand = systemRoleGrantCommand({
  name: 'StaffDocumentPermissionsBackfill',
  timestamp: STAFF_DOCUMENT_PERMISSIONS_BACKFILL_TIMESTAMP,
  grants: {
    manager: ['staff_document.view', 'staff_document.manage', 'staff_document.configure'],
    staff: ['staff_document.own'],
  },
});
