import * as fs from 'fs';
import * as path from 'path';

/**
 * Recruit prompt §7 (owner H47, SESSIONS-LIKE-TWENTY §6): the session-snapshot cache serves the sign-in check's input
 * (account status, roles, permissions, platform admin, maintenance, organisation suspension, workspace membership, session
 * liveness) from Redis for up to 60 s. That is only safe while EVERY code path that writes one of those inputs also deletes
 * the affected entries after its commit (Twenty relies on each writer remembering to call `invalidate`; nothing checks it).
 *
 * This census scans every non-test TypeScript file under packages/rab-server/src (migrations excluded: they run before the
 * process serves traffic, and `cache:flush usersession` covers a release) for a write to one of the tables below. Each such
 * file must either reach an invalidation primitive itself (one of INVALIDATION_PRIMITIVES), or be on REVIEWED_WITHOUT_DELETE
 * with the reason it is safe. A new writer fails this test until it is wired or reviewed. File-level on purpose: a finer
 * (per-function) check would be a parser; the integration tests prove each real path deletes at once.
 */
const SERVER_SRC = path.resolve(__dirname, '../..');

/** Tables whose rows decide the cached sign-in input. */
const TABLES: Readonly<Record<string, string>> = {
  user: 'User',
  user_role: 'UserRole',
  role_permission: 'RolePermission',
  user_permission_override: 'UserPermissionOverride',
  platform_admin: 'PlatformAdmin',
  organisation: 'Organisation',
  platform_config: 'PlatformConfig',
  workspace_membership: 'WorkspaceMembership',
  user_session: 'UserSession',
  refresh_token: 'RefreshToken',
};

/** Every one of these ends in `invalidateUserSessionCacheAfterCommit` (user-session-cache-invalidation.ts lists them). */
const INVALIDATION_PRIMITIVES = [
  'bumpUser',
  'bumpOrganisation',
  'bumpPlatformAdmin',
  'bumpRole',
  'revokeFamily',
  'revokeByToken',
  'revokeAllForUser',
  'revokeAllForUserExcept',
  'revokeAllForOrganisation',
  'revokeSessionsForPrivilegedGrant',
  'invalidateUserSessionCacheAfterCommit',
];

/** Reviewed writers that need no delete (path relative to packages/rab-server/src), with why. */
const REVIEWED_WITHOUT_DELETE: Readonly<Record<string, string>> = {
  'command/seed.command.ts': 'seed: creates fresh rows for a new database; no session exists for them yet',
  'command/seed-qa.command.ts': 'seed: creates fresh QA rows; no session exists for them yet',
  'command/seed-ai-demo.command.ts': 'seed: creates fresh demo rows; no session exists for them yet',
  'command/storage-migrate-local.command.ts': 'avatar_file_id / logo_file_id links only (display fields, never in the cached input)',
  'database/typeorm/core/mfa-schema-sql.ts':
    'SQL text of the MFA SECURITY DEFINER functions; MFA state is not in the cached input, and the TypeScript callers (mfa-management, mfa-login) revoke sessions and bumpUser',
  'database/typeorm/core/metadata-tables-sql.ts': "matched by a doc comment only (test teardowns' TRUNCATE core.organisation CASCADE); its SQL writes the workspace metadata tables",
  'database/typeorm/core/metadata-version-sql.ts': "matched by a doc comment only (the fixture's TRUNCATE core.organisation CASCADE); its SQL writes workspace_metadata_state",
  'database/typeorm/core/worker-dispatch-pointer-sql.ts': "invite expiry: status 'invited' → 'invite_expired' only; an invited account has never signed in, so it has no session",
  'database/typeorm/scripts/generate-workspace-fingerprints.ts': 'offline script against a scratch database',
  'database/typeorm/scripts/migrate/owner-login/owner-login-lifecycle-check.ts': 'migration-time owner-login check (runs before the process serves traffic)',
  'database/typeorm/scripts/migration-security-check.ts': 'offline security check against a scratch database',
  'database/typeorm/scripts/twenty-mode-check.ts': 'offline layout check against a scratch database',
  'engine/core-modules/auth/services/session-validity.service.ts': 'the last_seen_at / idle_expires_at bump: it extends a live session, never revokes one',
  'engine/core-modules/auth/token/backfill/user-session-backfill.service.ts': 'backfill INSERTs missing user_session rows for live families (adds rows, revokes nothing)',
  'engine/core-modules/tenant/workspace-membership.service.ts': 'membership INSERTs only (adds access; a missing delete only shows it up to 60 s later, never keeps a removed one)',
  'engine/core-modules/upgrade/upgrade-commands/system-role-grants.ts':
    'release-time system-role grant INSERTs (adds access only); a release flushes the usersession namespace',
  'modules/identity/services/organisation-settings-admin.service.ts': 'organisation name / timezone / slug / logo (display fields); sign-in methods go through OrganisationAuthProvidersService, which bumps',
  'modules/manager/services/venue-manager.service.ts': "a venue manager's avatar_file_id only (display field)",
  'modules/membership/services/member-invitation.service.ts': 'invitation acceptance creates a NEW account and its first role (no session exists for it yet)',
};

const SKIP_DIRS = new Set(['node_modules', 'dist', 'coverage', '__tests__', 'migrations']);
function sources(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name) && !entry.name.startsWith('.')) sources(full, out);
    } else if (entry.name.endsWith('.ts') && !/\.(spec|test)\.ts$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

// An optional schema qualifier: `core.`, `"core".`, or a templated `${schema}.` / `"${schema}".`.
const QUALIFIER = String.raw`(?:(?:"?[A-Za-z_]\w*"?|"?\$\{[^}]+\}"?)\.)?`;
function writePatterns(table: string, entity: string): RegExp[] {
  return [
    new RegExp(String.raw`\b(?:INSERT\s+INTO|UPDATE(?:\s+ONLY)?|DELETE\s+FROM(?:\s+ONLY)?|MERGE\s+INTO|TRUNCATE(?:\s+TABLE)?)\s+${QUALIFIER}"?${table}"?(?!\w)`, 'i'),
    new RegExp(
      [
        String.raw`\.(?:insert|save|update|delete|remove|upsert|softDelete|softRemove|restore|increment|decrement)\(\s*${entity}\b`,
        String.raw`\.into\(\s*${entity}\b`,
        String.raw`getRepository\(\s*${entity}\s*\)\.(?:insert|save|update|delete|remove|upsert|increment)`,
      ].join('|'),
    ),
  ];
}
const PATTERNS = Object.entries(TABLES).map(([table, entity]) => ({ table, patterns: writePatterns(table, entity) }));
const INVALIDATES = new RegExp(String.raw`\b(?:${INVALIDATION_PRIMITIVES.join('|')})\s*\(`);
const rel = (file: string) => path.relative(SERVER_SRC, file).split(path.sep).join('/');

function writers(): Map<string, { tables: string[]; invalidates: boolean }> {
  const found = new Map<string, { tables: string[]; invalidates: boolean }>();
  for (const file of sources(SERVER_SRC)) {
    const text = fs.readFileSync(file, 'utf8');
    const tables = PATTERNS.filter(({ patterns }) => patterns.some((p) => p.test(text))).map(({ table }) => table);
    if (tables.length > 0) found.set(rel(file), { tables, invalidates: INVALIDATES.test(text) });
  }
  return found;
}

describe('§7 session-snapshot cache: every writer of a cached sign-in input deletes the cache (or is reviewed)', () => {
  const found = writers();

  it('finds the writers it is meant to find (the scan is not vacuous)', () => {
    for (const file of [
      'modules/membership/services/members.service.ts',
      'modules/identity/services/role.service.ts',
      'engine/core-modules/platform-admin/organisation-suspension.service.ts',
      'engine/core-modules/auth/token/services/refresh-token.service.ts',
      'engine/core-modules/user-deletion/user-deletion.service.ts',
    ]) {
      expect(found.get(file)?.invalidates).toBe(true);
    }
  });

  it('no writer is left without an invalidation primitive or a reviewed reason', () => {
    const unreviewed = [...found.entries()]
      .filter(([file, w]) => !w.invalidates && !(file in REVIEWED_WITHOUT_DELETE))
      .map(([file, w]) => `${file} (${w.tables.join(', ')})`);
    expect(unreviewed).toEqual([]);
  });

  it('every reviewed entry is still a writer that deletes nothing (no stale allow-list entries)', () => {
    const stale = Object.keys(REVIEWED_WITHOUT_DELETE).filter((file) => !found.has(file) || found.get(file)!.invalidates);
    expect(stale).toEqual([]);
  });

  it("bumpRole deletes the role's organisation entries (Y4)", () => {
    const securityVersion = fs.readFileSync(path.join(SERVER_SRC, 'engine/core-modules/auth/services/security-version.service.ts'), 'utf8');
    const bumpRole = securityVersion.slice(securityVersion.indexOf('async bumpRole('), securityVersion.indexOf('async bumpOrganisation('));
    expect(bumpRole).toMatch(/invalidateUserSessionCacheAfterCommit\(manager, \{ kind: 'organisation', organisationId \}/);
  });
});
