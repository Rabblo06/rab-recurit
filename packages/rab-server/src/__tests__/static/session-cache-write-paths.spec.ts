import * as fs from 'fs';
import * as path from 'path';
import * as ts from 'typescript';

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
 *
 * Comments never count, neither as a write nor as an invalidation: they are blanked first with the TypeScript parser's own
 * comment ranges (`stripComments`), so a doc comment that quotes SQL is not a writer, and `//` inside a string or a
 * template literal (a URL, SQL text) is never mistaken for a comment.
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
  'database/typeorm/core/mfa-issued-recovery-code-sql.ts':
    "SQL text from #512: the require_two_factor DDL and ORGANISATION_REQUIRE_TWO_FACTOR_WRITE_SQL. The column is not in the cached input, and its one runtime writer (OrganisationTwoFactorRequirementService) calls securityVersion.bumpOrganisation on a change",
  'database/typeorm/core/platform-admin-can-impersonate-sql.ts':
    'SQL text from #573 (§121): the can_impersonate DDL and backfill, and its READ/WRITE statements. can_impersonate is not in the cached input (is_active_platform_admin reads revoked_at only); Admin Inspect re-reads it from PostgreSQL on every request (AdminInspectService.mayInspectTx), and its one runtime writer (PlatformAdminService.setAccess) ends the open inspect sessions when it is switched off',
  'database/typeorm/core/retention-purge-sql.ts': 'SQL text of the Phase D-1 N3 definer core.worker_cleanup_user_sessions (SQL-REVIEW §93.2 / §147): it deletes only sessions that ended (revoked, idle- or absolute-expired) more than 30 days ago AND whose refresh family is dead, so no cached snapshot can hold them as usable (the cache TTL is at most USER_SESSION_CACHE_MAX_TTL_SECONDS = 60 s, and a missing row fails closed); it revokes nothing live',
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

/**
 * The source with every comment replaced by spaces (newlines kept). Comment ranges come from the TypeScript parser: the
 * leading and trailing comment trivia of every node and of the end-of-file token. Text inside string, template and regex
 * literals is never trivia, so it is never touched.
 */
export function stripComments(text: string, fileName = 'file.ts'): string {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);
  const ranges = new Map<number, number>();
  const collect = (pos: number) => {
    for (const r of [...(ts.getLeadingCommentRanges(text, pos) ?? []), ...(ts.getTrailingCommentRanges(text, pos) ?? [])]) ranges.set(r.pos, r.end);
  };
  const visit = (node: ts.Node) => {
    collect(node.getFullStart());
    collect(node.getEnd());
    node.forEachChild(visit);
  };
  visit(source);
  collect(source.endOfFileToken.getFullStart());
  let out = '';
  let at = 0;
  for (const [start, end] of [...ranges.entries()].sort((a, b) => a[0] - b[0])) {
    if (start < at) continue;
    out += text.slice(at, start) + text.slice(start, end).replace(/[^\n]/g, ' ');
    at = end;
  }
  return out + text.slice(at);
}

/** Tables `text` writes, and whether it reaches an invalidation primitive; comments never count for either. */
export function scanWrites(text: string): { tables: string[]; invalidates: boolean } {
  const code = stripComments(text);
  return { tables: PATTERNS.filter(({ patterns }) => patterns.some((p) => p.test(code))).map(({ table }) => table), invalidates: INVALIDATES.test(code) };
}

function writers(): Map<string, { tables: string[]; invalidates: boolean }> {
  const found = new Map<string, { tables: string[]; invalidates: boolean }>();
  for (const file of sources(SERVER_SRC)) {
    const text = fs.readFileSync(file, 'utf8');
    // Cheap pre-filter on the raw text; only a candidate is parsed.
    if (!PATTERNS.some(({ patterns }) => patterns.some((p) => p.test(text)))) continue;
    const scanned = scanWrites(text);
    if (scanned.tables.length > 0) found.set(rel(file), scanned);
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

  it('a comment is never a write or an invalidation; SQL in strings and templates (even next to a URL) still is', () => {
    expect(scanWrites(`/** test teardowns run TRUNCATE core.organisation CASCADE */\nexport const x = 1;`).tables).toEqual([]);
    expect(scanWrites(`// UPDATE core."user" SET status = 'suspended'\nconst y = 2; /* DELETE FROM core.user_role */`).tables).toEqual([]);
    expect(scanWrites(`await m.query('UPDATE core.user_role SET x = 1'); // bumpUser(m, id) later`)).toEqual({ tables: ['user_role'], invalidates: false });
    expect(scanWrites("const u = 'https://example.test'; await m.query(`DELETE FROM core.refresh_token WHERE note = 'a//b'`);").tables).toEqual(['refresh_token']);
    expect(scanWrites("await m.query(`/* not a comment: SQL text */ UPDATE core.platform_config SET a = 1`); await this.v.bumpOrganisation(m, o);")).toEqual({
      tables: ['platform_config'],
      invalidates: true,
    });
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

/**
 * Owner H153 (review-552-H153 M-1): every self-service sign-out route shows a failed session-cache delete (503
 * SIGN_OUT_CACHE_NOT_CLEARED). The check lives in the SERVICE method (layer 2), after its transaction; a new sign-out
 * method, or one that loses the call, fails here.
 */
describe('owner H153: every self-service sign-out checks its session-cache delete', () => {
  const SIGN_OUTS: ReadonlyArray<[file: string, method: string, route: string]> = [
    ['engine/core-modules/auth/services/auth.service.ts', 'logout', 'POST /auth/logout'],
    ['modules/identity/services/profile.service.ts', 'revokeSession', 'DELETE /profile/sessions/:familyId'],
    ['modules/identity/services/profile.service.ts', 'revokeAllOtherSessions', 'DELETE /profile/sessions'],
    ['modules/identity/services/profile.service.ts', 'revokeAllSessions', 'POST /profile/sessions/logout-all'],
  ];

  function methodBody(file: string, method: string): string {
    const text = fs.readFileSync(path.join(SERVER_SRC, file), 'utf8');
    const start = text.search(new RegExp(String.raw`\n  async ${method}\(`));
    if (start < 0) throw new Error(`${file}: method ${method} not found`);
    const rest = text.slice(start + 1);
    const next = rest.slice(1).search(/\n  (?:async |private |public |\/\*\*|[a-zA-Z]+\()/);
    return next < 0 ? rest : rest.slice(0, next + 1);
  }

  it.each(SIGN_OUTS)('%s %s (%s) calls the sign-out cache check', (file, method) => {
    const body = methodBody(file, method);
    expect(body).toMatch(/\b(?:assertSignOutCacheCleared|assertSignedOutOfCache)\(/);
    // ... after the transaction, not inside it (the delete only runs after the commit).
    const check = body.search(/\b(?:assertSignOutCacheCleared|assertSignedOutOfCache)\(/);
    const tx = body.search(/runInTenantContext\(/);
    expect(tx).toBeGreaterThanOrEqual(0);
    expect(check).toBeGreaterThan(tx);
  });

  it('the profile helper asks for evidence of a delete (revoked: true)', () => {
    const text = fs.readFileSync(path.join(SERVER_SRC, 'modules/identity/services/profile.service.ts'), 'utf8');
    expect(text).toMatch(/assertSignOutCacheCleared\(this\.env\.get\('USER_SESSION_CACHE_ENABLED'\) === true, \{ revoked: true \}\)/);
  });
});

