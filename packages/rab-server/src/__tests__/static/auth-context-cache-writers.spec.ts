import * as fs from 'fs';
import * as path from 'path';
import * as ts from 'typescript';

/**
 * L2 (owner 1 Jan 15:50): "every path that changes a user's status (suspend, reinstate, delete, erase), membership or role
 * deletes that user's AUTH_CONTEXT cache entry in the same flow, awaited, surfacing a failure like H153 ... and add a test
 * that no writer is missing." Twenty calls `coreEntityCacheService.invalidate(...)` after each such write
 * (user.service.ts, user-workspace.service.ts, workspace.service.ts); nothing there checks that a writer remembered. This
 * census does.
 *
 * Three checks:
 *   1. CALL-SITE census (security review of #643, L: no longer file-level): every write, in every non-test TypeScript file
 *      under packages/rab-server/src (migrations excluded: they run before the process serves traffic), to a user's status,
 *      must_reset_password or deletion, `core.user_role`, `core.workspace_membership`, `core.organisation_member` or
 *      `core.role_permission` is attributed to its enclosing function or method (`file#method`). That method must itself
 *      await `assertAuthContextCacheInvalidated(` OUTSIDE its transaction callback, or be on REVIEWED_METHODS with the
 *      reason it needs no awaited delete of its own; a whole file may be on REVIEWED_FILES only when it is not runtime code
 *      (SQL text, seeds, offline scripts). A new writer fails here until it is wired or reviewed.
 *   2. METHOD pins: each known writer method calls `assertAuthContextCacheInvalidated(` in its OWN body, and OUTSIDE the
 *      transaction callback (`runInTenantContext` / `runInWorkspaceContext`), so the delete runs after the commit and its
 *      failure reaches the caller (the H153 sign-out census pins methods the same way).
 *   3. The after-commit chain: `UserSessionCacheService.invalidate` (reached by every bumpUser / bumpRole / bumpOrganisation
 *      / bumpPlatformAdmin and every revoke) calls `invalidateAuthContextCache(`.
 *
 * Comments never count: they are blanked with the TypeScript parser's own comment ranges before any pattern runs.
 */
const SERVER_SRC = path.resolve(__dirname, '../..');
const ASSERT_CALL = /\bassertAuthContextCacheInvalidated\s*\(/;

/** A write that can change what an AUTH_CONTEXT entry says about a user. */
const QUALIFIER = String.raw`(?:(?:"?[A-Za-z_]\w*"?|"?\$\{[^}]+\}"?)\.)?`;
const WRITE_PATTERNS: Readonly<Record<string, RegExp>> = {
  // Only the SET list counts (up to WHERE / FROM / RETURNING): a WHERE on status or deleted_at is not a write.
  user_status_sql: new RegExp(
    String.raw`UPDATE\s+(?:ONLY\s+)?${QUALIFIER}"user"(?:\s+\w+)?\s+SET\s+(?:(?!\bWHERE\b|\bFROM\b|\bRETURNING\b)[^;\x60])*?\b(?:status|deleted_at|must_reset_password)\s*=`,
    'i',
  ),
  user_status_orm: /\.update\(\s*User\s*,[^;]*?\{[^}]*\b(?:status|deletedAt|mustResetPassword)\s*:/,
  user_status_builder: /\.set\(\s*\{[^}]*\b(?:status\s*:\s*UserStatus\.|mustResetPassword\s*:)/,
  // Repository / entity-object writes: `userRepository.update(id, { status })`, `repo.save(user)`, `manager.save(User, ...)`.
  user_repository: /\b\w*[uU]ser(?:Repo|Repository)\s*\.\s*(?:save|update|upsert|insert|delete|remove|softDelete|softRemove|increment)\s*\(|\.save\(\s*(?:User\s*,\s*)?\w*[uU]ser\s*[,)]/,
  user_delete: new RegExp(String.raw`\.(?:softDelete|softRemove|delete|remove)\(\s*User\b|DELETE\s+FROM\s+${QUALIFIER}"user"(?!\w)`, 'i'),
  user_role: new RegExp(
    String.raw`(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+${QUALIFIER}"?user_role"?(?!\w)|\.(?:insert|save|update|delete|remove|upsert)\(\s*UserRole\b|\.into\(\s*UserRole\b`,
    'i',
  ),
  workspace_membership: new RegExp(
    String.raw`(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+${QUALIFIER}"?workspace_membership"?(?!\w)|\.(?:insert|save|update|delete|remove|upsert)\(\s*WorkspaceMembership\b|\b(?:suspend|reinstate)_workspace_membership\s*\(`,
    'i',
  ),
  organisation_member: new RegExp(
    String.raw`(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+${QUALIFIER}"?organisation_member"?(?!\w)|\.(?:insert|save|update|delete|remove|upsert)\(\s*OrganisationMember\b`,
    'i',
  ),
  role_permission: new RegExp(
    String.raw`(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+${QUALIFIER}"?role_permission"?(?!\w)|\.(?:insert|save|update|delete|remove|upsert)\(\s*RolePermission\b`,
    'i',
  ),
};

/** Whole files that are not runtime code (SQL text compared or installed elsewhere, seeds, offline scripts), with why. */
const REVIEWED_FILES: Readonly<Record<string, string>> = {
  'command/seed.command.ts': 'seed: fresh rows for a new database; no session, so no entry, exists for them',
  'command/seed-qa.command.ts': 'seed: fresh QA rows; no session exists for them',
  'command/seed-ai-demo.command.ts': 'seed: fresh demo rows; no session exists for them',
  'database/posture-drift/semantic-golden.pg16.ts': 'golden SQL text of the membership definers, compared in CI; never executed by the app',
  'database/posture-drift/semantic-golden.pg17.ts': 'golden SQL text of the membership definers, compared in CI; never executed by the app',
  'database/posture-drift/semantic-golden.pg18.ts': 'golden SQL text of the membership definers, compared in CI; never executed by the app',
  'database/typeorm/scripts/migration-security-check.ts': 'offline security check against a scratch database',
};

/** Runtime writer methods (`file#method`) that need no awaited delete of their own, with why. */
const REVIEWED_METHODS: Readonly<Record<string, string>> = {
  // SQL text installed by migrations / definers, not a TypeScript write path.
  'database/typeorm/core/worker-dispatch-pointer-sql.ts#<module>':
    "invite expiry definer text: 'invited' → 'invite_expired' (and a never-activated invite's removal); an invited account never signed in, so it has no entry",
  'engine/core-modules/upgrade/upgrade-commands/system-role-grants.ts#<module>': 'release-time system-role grant SQL (adds access only); a release flushes the authctx namespace',
  // Inside a caller's transaction: the caller is the one that awaits the delete (and is pinned below).
  'engine/core-modules/auth/services/account-lifecycle.service.ts#adminResetPassword':
    'runs inside the caller’s transaction (it takes its EntityManager); its only callers, ManagerService.resetPassword and StaffService.resetPassword, are pinned',
  'engine/core-modules/tenant/workspace-membership.service.ts#suspendForUser':
    'runs inside the caller’s transaction (it takes its EntityManager); callers: ManagerService.setActive, StaffService.setEmploymentStatus, MembersService.suspend, suspendContainmentTargets (pinned), UserDeletionService.softDelete (below)',
  'engine/core-modules/tenant/workspace-membership.service.ts#reinstateForUser':
    'runs inside the caller’s transaction (it takes its EntityManager); callers: ManagerService.setActive, StaffService.setEmploymentStatus, MembersService.reinstate (all pinned)',
  'engine/core-modules/tenant/workspace-membership.service.ts#assignToWorkspace': 'membership INSERT for a new or newly assigned member: adds access only (a stale entry can only lack it)',
  'engine/core-modules/tenant/workspace-membership.service.ts#assignOwnWorkspace': "the workspace owner's own membership at workspace creation: adds access only",
  'engine/core-modules/user-deletion/user-deletion.service.ts#softDelete':
    'runs inside the caller’s transaction (it takes its EntityManager); callers: ManagerService deleteUser / deleteVenueManagerUser and StaffService deleteUser (pinned)',
  'engine/core-modules/user-deletion/user-deletion.service.ts#tryHardDelete': 'runs inside the caller’s transaction (it takes its EntityManager); same pinned callers; only a never-activated invite with no history (no session, no entry)',
  'modules/identity/services/role.service.ts#setPermissions': 'runs inside the caller’s transaction (it takes its EntityManager); callers: RoleService.create (a new role nobody holds) and RoleService.update (pinned)',
  // Self-service password changes and first activation: each bumpUser()s in its transaction, which reaches
  // UserSessionCacheService.invalidate → invalidateAuthContextCache after the commit; must_reset_password is in the key.
  'engine/core-modules/auth/services/auth.service.ts#setPassword': "the user's own password change (clears must_reset_password); bumpUser → after-commit delete; the value is in the key",
  'engine/core-modules/auth/services/auth.service.ts#resetPassword': 'reset by emailed token (clears must_reset_password); bumpUser → after-commit delete; the value is in the key',
  'engine/core-modules/auth/services/auth.service.ts#activateAccount': "'invited' → 'active' with the first password: adds access; an invited account has no entry",
  'engine/core-modules/auth/services/auth.service.ts#completeLogin': "'invited' → 'active' on the first sign-in: adds access; an invited account has no entry",
  'modules/manager/services/organisation-onboarding.service.ts#acceptCeoInvitationTx': 'CEO invitation acceptance activates a never-signed-in account (adds access; no entry)',
  // New accounts and their first role / membership: no session exists yet, so no entry can exist.
  'modules/manager/services/manager.service.ts#createWithin': 'a new manager account and its first role: no session yet',
  'modules/manager/services/manager.service.ts#createFromAcceptedInvitation': 'an accepted invitation creates the account and its first role: no session yet',
  'modules/manager/services/manager.service.ts#grantOperationalIdentity': 'bootstrap grant of the operational role (adds access only; idempotent once granted)',
  'modules/manager/services/manager.service.ts#ensureRole': 'creates a missing system role definition and its grants (nobody holds it yet)',
  'modules/staff/services/staff.service.ts#create': 'a new staff account and its first role: no session yet',
  'modules/staff/services/staff.service.ts#createFromAcceptedInvitation': 'an accepted invitation creates the account and its first role: no session yet',
  'modules/staff/services/staff.service.ts#ensureStaffRole': 'creates a missing system staff role definition and its grants (nobody holds it yet)',
  'modules/membership/services/member-invitation.service.ts#acceptCore': 'invitation acceptance creates a NEW account, its first role and membership (no session yet)',
  'modules/identity/platform-admin-bootstrap/services/operational-identity.ts#ensureOperationalIdentity': 'bootstrap of a new operational identity and its first role; no session exists for it yet',
  'modules/ai/services/ai-agent-role.service.ts#setFlags': 'agent-only roles (assignableToAgents): no signed-in user holds one; bumpRole still reaches the after-commit delete',
};

/** Writer methods that must await the delete after their transaction: [file, class method]. */
const METHOD_PINS: ReadonlyArray<readonly [string, string]> = [
  ['modules/manager/services/manager.service.ts', 'setActive'],
  ['modules/manager/services/manager.service.ts', 'deleteUser'],
  ['modules/manager/services/manager.service.ts', 'deleteVenueManagerUser'],
  ['modules/manager/services/manager.service.ts', 'erasePersonalData'],
  ['modules/staff/services/staff.service.ts', 'setEmploymentStatus'],
  ['modules/staff/services/staff.service.ts', 'deleteUser'],
  ['modules/staff/services/staff.service.ts', 'erasePersonalData'],
  ['modules/membership/services/members.service.ts', 'changeRole'],
  ['modules/membership/services/members.service.ts', 'suspend'],
  ['modules/membership/services/members.service.ts', 'reinstate'],
  ['modules/identity/services/role.service.ts', 'update'],
  ['modules/manager/services/manager.service.ts', 'resetPassword'],
  ['modules/staff/services/staff.service.ts', 'resetPassword'],
  ['command/containment/suspend-test-accounts.ts', 'suspendContainmentTargets'],
];

const TRANSACTION_RUNNERS = new Set(['runInTenantContext', 'runInWorkspaceContext']);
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

const rel = (file: string) => path.relative(SERVER_SRC, file).split(path.sep).join('/');

function parse(text: string, fileName = 'file.ts'): ts.SourceFile {
  return ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
}

/** The source with every comment replaced by spaces (newlines kept); string, template and regex literals untouched. */
function stripComments(text: string): string {
  const source = parse(text);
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

function writesIn(code: string): string[] {
  return Object.entries(WRITE_PATTERNS)
    .filter(([, pattern]) => pattern.test(code))
    .map(([name]) => name);
}

function findFunction(source: ts.SourceFile, name: string): ts.FunctionLikeDeclaration | null {
  let found: ts.FunctionLikeDeclaration | null = null;
  const visit = (node: ts.Node) => {
    if (found) return;
    if ((ts.isMethodDeclaration(node) || ts.isFunctionDeclaration(node)) && node.name && node.name.getText(source) === name && node.body) {
      found = node;
      return;
    }
    node.forEachChild(visit);
  };
  visit(source);
  return found;
}

/** True when `node` sits inside a callback passed to runInTenantContext / runInWorkspaceContext (i.e. before the commit). */
function insideTransactionCallback(node: ts.Node, source: ts.SourceFile): boolean {
  for (let at: ts.Node | undefined = node.parent; at; at = at.parent) {
    if ((ts.isArrowFunction(at) || ts.isFunctionExpression(at)) && at.parent && ts.isCallExpression(at.parent)) {
      const callee = at.parent.expression;
      const calleeName = ts.isPropertyAccessExpression(callee) ? callee.name.getText(source) : callee.getText(source);
      if (TRANSACTION_RUNNERS.has(calleeName)) return true;
    }
  }
  return false;
}

/** The assert calls in `fn`'s own body, each with whether it runs inside the transaction callback. */
function assertCallsIn(fn: ts.FunctionLikeDeclaration, source: ts.SourceFile): Array<{ insideTransaction: boolean }> {
  const calls: Array<{ insideTransaction: boolean }> = [];
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && node.expression.getText(source) === 'assertAuthContextCacheInvalidated') {
      calls.push({ insideTransaction: insideTransactionCallback(node, source) });
    }
    node.forEachChild(visit);
  };
  if (fn.body) visit(fn.body);
  return calls;
}

type NamedFunction = ts.FunctionLikeDeclaration & { body: ts.Node };

/** The OUTERMOST named function around `pos`: a class method, a function declaration, or `const name = (...) => ...`. */
function enclosingFunction(source: ts.SourceFile, pos: number): { name: string; fn: NamedFunction | null } {
  let found: { name: string; fn: NamedFunction } | null = null;
  const visit = (node: ts.Node) => {
    if (found || pos < node.getStart(source) || pos >= node.getEnd()) return;
    if ((ts.isMethodDeclaration(node) || ts.isFunctionDeclaration(node) || ts.isConstructorDeclaration(node)) && node.body) {
      const name = ts.isConstructorDeclaration(node) ? 'constructor' : (node.name?.getText(source) ?? '<anonymous>');
      found = { name, fn: node as NamedFunction };
      return;
    }
    if (ts.isVariableDeclaration(node) && node.initializer && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))) {
      found = { name: node.name.getText(source), fn: node.initializer as NamedFunction };
      return;
    }
    node.forEachChild(visit);
  };
  visit(source);
  return found ?? { name: '<module>', fn: null };
}

/** Every writer call site in one file, attributed to `file#method`, and whether that method awaits the delete after commit. */
function writerSites(name: string, text: string): Array<{ site: string; table: string; covered: boolean }> {
  const code = stripComments(text);
  const source = parse(code, name);
  const sites: Array<{ site: string; table: string; covered: boolean }> = [];
  for (const [table, pattern] of Object.entries(WRITE_PATTERNS)) {
    const global = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`);
    for (const match of code.matchAll(global)) {
      const { name: method, fn } = enclosingFunction(source, match.index ?? 0);
      const calls = fn ? assertCallsIn(fn, source) : [];
      sites.push({ site: `${name}#${method}`, table, covered: calls.length > 0 && calls.every((c) => !c.insideTransaction) });
    }
  }
  return sites;
}

/** The writer sites (deduplicated, with their tables) that neither await the delete nor are reviewed. */
function uncoveredWriterSites(
  files: ReadonlyArray<{ name: string; text: string }>,
  reviewedFiles: Readonly<Record<string, string>>,
  reviewedMethods: Readonly<Record<string, string>>,
): string[] {
  const missing = new Map<string, Set<string>>();
  for (const { name, text } of files) {
    if (reviewedFiles[name] || !Object.values(WRITE_PATTERNS).some((p) => p.test(text))) continue;
    for (const { site, table, covered } of writerSites(name, text)) {
      if (covered || reviewedMethods[site]) continue;
      missing.set(site, (missing.get(site) ?? new Set()).add(table));
    }
  }
  return [...missing.entries()].map(([site, tables]) => `${site} (${[...tables].sort().join(', ')})`).sort();
}

describe('AUTH_CONTEXT cache writer census (L2, owner 1 Jan 15:50)', () => {
  const files = sources(SERVER_SRC);

  it('every writer call site sits in a method that awaits the delete after its commit, or is reviewed', () => {
    const all = files.map((file) => ({ name: rel(file), text: fs.readFileSync(file, 'utf8') }));
    expect(uncoveredWriterSites(all, REVIEWED_FILES, REVIEWED_METHODS)).toEqual([]);
  });

  it('every reviewed entry still names a real file and a real writer site, so the lists cannot go stale', () => {
    const staleFiles = Object.keys(REVIEWED_FILES).filter((name) => !fs.existsSync(path.join(SERVER_SRC, name)));
    const staleMethods = Object.keys(REVIEWED_METHODS).filter((site) => {
      const [name] = site.split('#');
      const file = path.join(SERVER_SRC, name!);
      return !fs.existsSync(file) || !writerSites(name!, fs.readFileSync(file, 'utf8')).some((w) => w.site === site);
    });
    expect({ staleFiles, staleMethods }).toEqual({ staleFiles: [], staleMethods: [] });
  });

  it.each(METHOD_PINS)('%s %s awaits assertAuthContextCacheInvalidated after its transaction', (file, method) => {
    const text = fs.readFileSync(path.join(SERVER_SRC, file), 'utf8');
    const source = parse(stripComments(text), file);
    const fn = findFunction(source, method);
    expect({ file, method, found: fn !== null }).toEqual({ file, method, found: true });
    const calls = assertCallsIn(fn!, source);
    expect({ file, method, calls: calls.length > 0 }).toEqual({ file, method, calls: true });
    // Inside the callback the delete would run before the commit (a rollback would then have cleared a cache for nothing,
    // and a concurrent fill could put the old state back before the commit). Every call must be after it.
    expect({ file, method, insideTransaction: calls.filter((c) => c.insideTransaction).length }).toEqual({ file, method, insideTransaction: 0 });
  });

  it('UserSessionCacheService.invalidate (every bump and revoke after commit) also deletes the AUTH_CONTEXT entries', () => {
    const file = 'engine/core-modules/auth/services/user-session-cache.service.ts';
    const source = parse(stripComments(fs.readFileSync(path.join(SERVER_SRC, file), 'utf8')), file);
    const fn = findFunction(source, 'invalidate');
    expect(fn).not.toBeNull();
    expect(/\binvalidateAuthContextCache\s*\(/.test(fn!.body!.getText(source))).toBe(true);
  });

  describe('the census itself can fail (negative controls)', () => {
    it('finds a raw status UPDATE, an ORM status update, a user_role delete and a membership definer call', () => {
      expect(writesIn(`await m.query(\`UPDATE core."user" SET status = 'suspended' WHERE id = $1\`, [id]);`)).toEqual(['user_status_sql']);
      expect(writesIn(`await manager.update(User, id, { status: UserStatus.SUSPENDED });`)).toEqual(['user_status_orm']);
      expect(writesIn(`await m.query('DELETE FROM core.user_role WHERE user_id = $1', [id]);`)).toEqual(['user_role']);
      expect(writesIn(`await m.query('SELECT core.suspend_workspace_membership($1, $2)', [a, b]);`)).toEqual(['workspace_membership']);
    });

    it('a WHERE clause on status or deleted_at is not a write, and a comment never counts', () => {
      expect(writesIn(`UPDATE core."user" u SET totp_secret = $1 WHERE u.deleted_at IS NULL AND u.status = 'active'`)).toEqual([]);
      expect(writesIn(stripComments(`// UPDATE core."user" SET status = 'suspended'\nconst x = 1;`))).toEqual([]);
    });

    it('the call-site census over whole files: an unwired writer, a writer beside a wired method, and an assert inside the transaction are all reported', () => {
      const files = [
        {
          name: 'modules/x/unwired.service.ts',
          text: `class A { async suspend(id) { await this.t.runInTenantContext(c, async (m) => { await m.update(User, id, { status: UserStatus.SUSPENDED }); }); } }`,
        },
        {
          // One method is wired; its neighbour in the same file is not. A file-level check would pass this file.
          name: 'modules/x/half.service.ts',
          text: `class B {
            async a(id) { await this.t.runInTenantContext(c, async (m) => m.query('DELETE FROM core.user_role WHERE user_id = $1', [id])); await assertAuthContextCacheInvalidated([{ kind: 'user', userId: id }], 'r'); }
            async b(id) { await this.userRepository.update(id, { mustResetPassword: true }); }
          }`,
        },
        {
          name: 'modules/x/inside.service.ts',
          text: `class C { async c(id) { await this.t.runInWorkspaceContext(c, async (m) => { await m.query('DELETE FROM core.organisation_member WHERE user_id = $1', [id]); await assertAuthContextCacheInvalidated([], 'r'); }); } }`,
        },
        { name: 'modules/x/saved.service.ts', text: `class D { async d(user) { user.status = 'suspended'; await this.repo.save(user); } }` },
      ];
      expect(uncoveredWriterSites(files, {}, {})).toEqual([
        'modules/x/half.service.ts#b (user_repository)',
        'modules/x/inside.service.ts#c (organisation_member)',
        'modules/x/saved.service.ts#d (user_repository)',
        'modules/x/unwired.service.ts#suspend (user_status_orm)',
      ]);
      // ...and a reviewed method or file is accepted, exactly that one.
      expect(uncoveredWriterSites(files, { 'modules/x/saved.service.ts': 'test' }, { 'modules/x/half.service.ts#b': 'test' })).toEqual([
        'modules/x/inside.service.ts#c (organisation_member)',
        'modules/x/unwired.service.ts#suspend (user_status_orm)',
      ]);
    });

    it('an assert inside the transaction callback is reported, one after it is not', () => {
      const inside = parse(`class S { async m() { await this.t.runInTenantContext(ctx, async (m) => { await assertAuthContextCacheInvalidated([], 'r'); }); } }`);
      const after = parse(`class S { async m() { await this.t.runInTenantContext(ctx, async (m) => 1); await assertAuthContextCacheInvalidated([], 'r'); } }`);
      expect(assertCallsIn(findFunction(inside, 'm')!, inside)).toEqual([{ insideTransaction: true }]);
      expect(assertCallsIn(findFunction(after, 'm')!, after)).toEqual([{ insideTransaction: false }]);
    });
  });
});
