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
 *   1. FILE census: every non-test TypeScript file under packages/rab-server/src (migrations excluded: they run before the
 *      process serves traffic) that writes a user's status or deletion, `core.user_role`, `core.workspace_membership` or
 *      `core.role_permission` either calls `assertAuthContextCacheInvalidated(` or is on REVIEWED with the reason it needs
 *      no awaited delete. A new writer fails here until it is wired or reviewed.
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
    String.raw`UPDATE\s+(?:ONLY\s+)?${QUALIFIER}"user"(?:\s+\w+)?\s+SET\s+(?:(?!\bWHERE\b|\bFROM\b|\bRETURNING\b)[^;\x60])*?\b(?:status|deleted_at)\s*=`,
    'i',
  ),
  user_status_orm: /\.update\(\s*User\s*,[^;]*?\{[^}]*\b(?:status|deletedAt)\s*:/,
  user_status_builder: /\.set\(\s*\{[^}]*\bstatus\s*:\s*UserStatus\./,
  user_delete: new RegExp(String.raw`\.(?:softDelete|softRemove|delete|remove)\(\s*User\b|DELETE\s+FROM\s+${QUALIFIER}"user"(?!\w)`, 'i'),
  user_role: new RegExp(
    String.raw`(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+${QUALIFIER}"?user_role"?(?!\w)|\.(?:insert|save|update|delete|remove|upsert)\(\s*UserRole\b|\.into\(\s*UserRole\b`,
    'i',
  ),
  workspace_membership: new RegExp(
    String.raw`(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+${QUALIFIER}"?workspace_membership"?(?!\w)|\.(?:insert|save|update|delete|remove|upsert)\(\s*WorkspaceMembership\b|\b(?:suspend|reinstate)_workspace_membership\s*\(`,
    'i',
  ),
  role_permission: new RegExp(
    String.raw`(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+${QUALIFIER}"?role_permission"?(?!\w)|\.(?:insert|save|update|delete|remove|upsert)\(\s*RolePermission\b`,
    'i',
  ),
};

/** Writers that need no awaited delete of their own (path relative to packages/rab-server/src), with why. */
const REVIEWED: Readonly<Record<string, string>> = {
  'command/seed.command.ts': 'seed: fresh rows for a new database; no session, so no entry, exists for them',
  'command/seed-qa.command.ts': 'seed: fresh QA rows; no session exists for them',
  'command/seed-ai-demo.command.ts': 'seed: fresh demo rows; no session exists for them',
  'database/posture-drift/semantic-golden.pg16.ts': 'golden SQL text of the membership definers, compared in CI; never executed by the app',
  'database/posture-drift/semantic-golden.pg17.ts': 'golden SQL text of the membership definers, compared in CI; never executed by the app',
  'database/posture-drift/semantic-golden.pg18.ts': 'golden SQL text of the membership definers, compared in CI; never executed by the app',
  'database/typeorm/core/admin-member-directory-sql.ts': 'SQL text; its writes run through services pinned below (the definers bump the membership version in the key)',
  'database/typeorm/core/worker-dispatch-pointer-sql.ts': "invite expiry: 'invited' → 'invite_expired' only; an invited account never signed in, so it has no session and no entry",
  'database/typeorm/scripts/migration-security-check.ts': 'offline security check against a scratch database',
  'engine/core-modules/auth/services/security-version.service.ts':
    'reads only (readVector); the bump methods reach UserSessionCacheService.invalidate → invalidateAuthContextCache after commit',
  'engine/core-modules/auth/services/auth.service.ts': "first sign-in: 'invited' → 'active' only, which adds access (an invited account has no entry)",
  'engine/core-modules/tenant/workspace-membership.service.ts': 'runs inside the caller’s transaction; every caller is pinned in METHOD_PINS (or is on this list)',
  'engine/core-modules/user-deletion/user-deletion.service.ts': 'runs inside the caller’s transaction; its callers (ManagerService / StaffService deleteUser and erasePersonalData) are pinned',
  'engine/core-modules/upgrade/upgrade-commands/system-role-grants.ts': 'release-time system-role grant INSERTs (adds access only); a release flushes the authctx namespace',
  'modules/ai/services/ai-agent-role.service.ts': 'agent-only roles (assignableToAgents); no signed-in user holds one, and bumpRole still reaches the after-commit delete',
  'modules/identity/platform-admin-bootstrap/services/operational-identity.ts': 'bootstrap of a new operational identity and its first role; no session exists for it yet',
  'modules/membership/services/member-invitation.service.ts': 'invitation acceptance creates a NEW account and its first role (no session exists for it yet)',
  'modules/offer/services/venue-offer-pipeline.service.ts': 'creates a new staff account (adds a user; no session exists for it yet)',
  'modules/manager/services/organisation-onboarding.service.ts': 'accounts created during onboarding, never activated yet (no session)',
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

describe('AUTH_CONTEXT cache writer census (L2, owner 1 Jan 15:50)', () => {
  const files = sources(SERVER_SRC);

  it('every status / deletion / user_role / workspace_membership / role_permission writer awaits the delete or is reviewed', () => {
    const missing: string[] = [];
    for (const file of files) {
      const text = fs.readFileSync(file, 'utf8');
      if (!Object.values(WRITE_PATTERNS).some((p) => p.test(text))) continue;
      const code = stripComments(text);
      const tables = writesIn(code);
      if (tables.length === 0) continue;
      const name = rel(file);
      if (ASSERT_CALL.test(code) || REVIEWED[name]) continue;
      missing.push(`${name} (${tables.join(', ')})`);
    }
    expect(missing).toEqual([]);
  });

  it('every reviewed entry still exists, so the list cannot go stale', () => {
    const stale = Object.keys(REVIEWED).filter((name) => !fs.existsSync(path.join(SERVER_SRC, name)));
    expect(stale).toEqual([]);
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

    it('an assert inside the transaction callback is reported, one after it is not', () => {
      const inside = parse(`class S { async m() { await this.t.runInTenantContext(ctx, async (m) => { await assertAuthContextCacheInvalidated([], 'r'); }); } }`);
      const after = parse(`class S { async m() { await this.t.runInTenantContext(ctx, async (m) => 1); await assertAuthContextCacheInvalidated([], 'r'); } }`);
      expect(assertCallsIn(findFunction(inside, 'm')!, inside)).toEqual([{ insideTransaction: true }]);
      expect(assertCallsIn(findFunction(after, 'm')!, after)).toEqual([{ insideTransaction: false }]);
    });
  });
});
