import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

/**
 * #499 security review M1 (2026-12-26; tw-be-SQL-DRAFT.md TW-1b revision 2): ONE lock order for the two session tables.
 *
 * `RefreshTokenService.renew()` locks the refresh_token row, then the user_session row (both FOR SHARE). A revoke that
 * writes user_session FIRST and refresh_token second forms a cycle with a concurrent renewal and deadlocks (40P01) —
 * admin "sign out everywhere", the admin MFA reset (since removed, #569) and password-sign-in-disabled all did. This pins the order across the whole
 * server, so a new revoke path cannot reintroduce it:
 *   1. In every source file, each user_session revoke is directly preceded (no other session write in between) by a
 *      refresh_token revoke.
 *      - A session revoke is raw SQL `UPDATE core.user_session [alias] SET … revoked_at = …` (any column order, quoted
 *        or not), or ANY TypeORM write of the entity: `.update(UserSession, …)`, `createQueryBuilder().update(UserSession)`,
 *        `getRepository(UserSession).update(…)`. A TypeORM write is counted whatever columns it sets (conservative).
 *      - A token revoke is the same shapes for `core.refresh_token` / `RefreshToken`.
 *   2. No source file takes a row lock on user_session except renew() itself, which takes it after the token row:
 *      - SQL in any string literal (backtick, single or double quotes) that reads `FROM core.user_session` with a
 *        `FOR UPDATE|NO KEY UPDATE|SHARE|KEY SHARE` clause not narrowed to another table (`FOR UPDATE OF u`);
 *      - a TypeORM read of UserSession with a `lock:` option, or a query builder over UserSession with `.setLock(`.
 *      A path that locks the session rows first (as the password revocation did) would reverse the order whatever it
 *      writes next.
 * Migrations are scanned too (function bodies are SQL literals). Comment lines are ignored, so prose that quotes a
 * statement is not counted. Each detector is pinned below by a fixture per form, so a regex that silently stops matching
 * fails here. Statement order inside each runtime path is unit-tested separately (session-revoke-lock-order.paths.spec.ts),
 * and a function body changed in the database outside a migration is caught by the semantic posture golden.
 */
const SRC = join(__dirname, '..', '..', '..');

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      if (name === '__tests__' || name === 'node_modules') continue;
      out.push(...sourceFiles(path));
    } else if (name.endsWith('.ts') && !name.endsWith('.spec.ts') && !name.endsWith('.d.ts')) {
      out.push(path);
    }
  }
  return out;
}

/** Blanks `//` and JSDoc / block-comment lines (keeping offsets and line numbers), so quoted prose is not a statement. */
function withoutCommentLines(text: string): string {
  return text
    .split('\n')
    .map((line) => (/^\s*(\/\/|\/\*|\*)/.test(line) ? ' '.repeat(line.length) : line))
    .join('\n');
}

const table = (name: string) => `"?core"?\\s*\\.\\s*"?${name}"?`;
/** `UPDATE <table> [[AS] alias] SET … revoked_at =` inside one statement (no `;` or closing quote in between). */
const sqlRevoke = (name: string) => `UPDATE\\s+${table(name)}(?:\\s+(?:AS\\s+)?(?!SET\\b)[A-Za-z_]\\w*)?\\s+SET\\b[^;\`]*?"?\\brevoked_at"?\\s*=(?!=)`;
/** Any TypeORM write of the entity. */
const ormWrite = (entity: string) => `\\.update\\(\\s*${entity}\\b|getRepository\\(\\s*${entity}\\s*\\)\\s*\\.(?:update|save|upsert)\\(`;

const SESSION_REVOKE = new RegExp(`${sqlRevoke('user_session')}|${ormWrite('UserSession')}`, 'gi');
const TOKEN_REVOKE = new RegExp(`${sqlRevoke('refresh_token')}|${ormWrite('RefreshToken')}`, 'gi');
const SESSION_LOCK = /\bFOR\s+(NO\s+KEY\s+UPDATE|UPDATE|SHARE|KEY\s+SHARE)\b(?!\s+OF\b)/i;
const FROM_SESSION = new RegExp(`FROM\\s+${table('user_session')}`, 'i');
const RENEW_FILE = 'engine/core-modules/auth/token/services/refresh-token.service.ts';

/** Offending line numbers: a session revoke whose previous session-table write in the file is not a token revoke. */
function revokeOrderOffenders(text: string): number[] {
  const clean = withoutCommentLines(text);
  const events = [
    ...[...clean.matchAll(SESSION_REVOKE)].map((m) => ({ at: m.index!, kind: 'session' as const })),
    ...[...clean.matchAll(TOKEN_REVOKE)].map((m) => ({ at: m.index!, kind: 'token' as const })),
  ].sort((a, b) => a.at - b.at);
  return events.filter((event, i) => event.kind === 'session' && events[i - 1]?.kind !== 'token').map((e) => clean.slice(0, e.at).split('\n').length);
}

/** The text of the call whose `(` is at `open`, balanced on parentheses (bounded). */
function callArguments(text: string, open: number): string {
  let depth = 0;
  for (let i = open; i < text.length && i < open + 4000; i += 1) {
    if (text[i] === '(') depth += 1;
    else if (text[i] === ')' && (depth -= 1) === 0) return text.slice(open, i + 1);
  }
  return text.slice(open, open + 4000);
}

/** Row locks on user_session outside renew(): SQL in any string literal, TypeORM `lock:` options and `.setLock(`. */
function sessionLockOffenders(path: string, text: string): string[] {
  const clean = withoutCommentLines(text);
  const out: string[] = [];
  const literals = clean.match(/`[^`]*`|'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"/g) ?? [];
  for (const statement of literals.flatMap((literal) => literal.slice(1, -1).split(';'))) {
    if (!FROM_SESSION.test(statement) || !SESSION_LOCK.test(statement)) continue;
    if (path === RENEW_FILE && /WHERE id = \$1 FOR SHARE\s*$/.test(statement)) continue;
    // The Phase D-1 N3 retention batch, exactly this one statement (owner H236 A, 2027-01-01 08:10).
    if (path === 'database/typeorm/core/retention-purge-sql.ts' && /^WITH batch AS MATERIALIZED \(\s*SELECT s\.id FROM core\.user_session s[\s\S]*LIMIT p_batch FOR UPDATE SKIP LOCKED\s*\)\s*DELETE FROM core\.user_session o\s+USING batch b\s+WHERE o\.id = b\.id$/.test(statement.trim())) continue;
    out.push(`${path}: ${statement.trim().slice(0, 80).replace(/\s+/g, ' ')}`);
  }
  // TypeORM reads with a `lock:` option: find*(UserSession, { … lock … }) or getRepository(UserSession).find*({ … lock … }).
  const lockedReads = [
    ...[...clean.matchAll(/\.(?:findOne|findOneBy|findOneOrFail|find|findBy)(\()\s*UserSession\b/g)].map((m) => ({ at: m.index!, open: m.index! + m[0].indexOf('(') })),
    ...[...clean.matchAll(/getRepository\(\s*UserSession\s*\)\s*\.\w+\(/g)].map((m) => ({ at: m.index!, open: m.index! + m[0].length - 1 })),
  ];
  for (const { at, open } of lockedReads) {
    if (/\block\s*:/.test(callArguments(clean, open))) out.push(`${path}:${clean.slice(0, at).split('\n').length} TypeORM lock on UserSession`);
  }
  // Query builders over UserSession that call setLock before the statement ends.
  for (const m of clean.matchAll(/createQueryBuilder\(\s*UserSession\b|\.from\(\s*UserSession\b|getRepository\(\s*UserSession\s*\)\s*\.createQueryBuilder\(/g)) {
    const end = clean.indexOf(';', m.index!);
    if (/\.setLock\(/.test(clean.slice(m.index!, end === -1 ? undefined : end))) out.push(`${path}:${clean.slice(0, m.index).split('\n').length} query-builder lock on UserSession`);
  }
  return out;
}

const files = sourceFiles(SRC).map((path) => ({ path: relative(SRC, path).split(sep).join('/'), text: readFileSync(path, 'utf8') }));

describe('session tables: one lock order (refresh_token, then user_session) everywhere (M1)', () => {
  it('finds the revoke paths it guards (the scan is not vacuous) and reaches the migrations', () => {
    const once = new RegExp(SESSION_REVOKE.source, 'i');
    const withSessionRevoke = files.filter((f) => once.test(withoutCommentLines(f.text))).map((f) => f.path);
    expect(withSessionRevoke).toEqual(
      expect.arrayContaining([
        'engine/core-modules/auth/token/services/refresh-token.service.ts',
        'engine/core-modules/platform-admin/admin-users.service.ts',
        // (engine/core-modules/auth/services/mfa-management.service.ts left the list with the admin MFA reset, #569.)
        'engine/core-modules/platform-admin/privileged-grant-session-reset.ts',
      ]),
    );
    expect(files.some((f) => f.path.startsWith('database/typeorm/core/migrations/'))).toBe(true);
  });

  it('every user_session revoke is directly preceded by a refresh_token revoke in the same file', () => {
    const offenders = files.flatMap(({ path, text }) => revokeOrderOffenders(text).map((line) => `${path}:${line}`));
    expect(offenders).toEqual([]);
  });

  it('only renew() row-locks user_session (FOR SHARE, after the token row); no path locks the session rows first', () => {
    expect(files.flatMap(({ path, text }) => sessionLockOffenders(path, text))).toEqual([]);
  });
});

describe('the detectors catch every form (#499 re-review L-A fixtures)', () => {
  const tick = '`';
  it.each([
    ['TypeORM manager.update(UserSession, …)', `await manager.update(UserSession, { id }, { revokedAt: new Date() });`],
    ['query builder .update(UserSession)', `await manager.createQueryBuilder().update(UserSession).set({ revokedAt: new Date() }).where('id = :id', { id }).execute();`],
    ['getRepository(UserSession).update(…)', `await manager.getRepository(UserSession).update({ id }, { revokedAt: new Date() });`],
    ['an aliased table', `await manager.query(${tick}UPDATE core.user_session us SET revoked_at = now() WHERE us.id = $1${tick}, [id]);`],
    ['an AS alias', `await manager.query(${tick}UPDATE core.user_session AS s SET revoked_at = now() WHERE s.id = $1${tick}, [id]);`],
    ['another column first in SET', `await manager.query(${tick}UPDATE core.user_session SET revoked_reason = 'x', revoked_at = now() WHERE id = $1${tick}, [id]);`],
    ['a quoted identifier, multi-line', `await manager.query(${tick}UPDATE "core"."user_session"\n   SET security_version = security_version + 1,\n       "revoked_at" = now()\n WHERE id = $1${tick});`],
    ['single-quoted SQL', `await manager.query('UPDATE core.user_session SET revoked_at = now() WHERE id = $1', [id]);`],
    ['a session revoke BEFORE the token revoke', `await manager.query(${tick}UPDATE core.user_session SET revoked_at = now()${tick});\nawait manager.update(RefreshToken, { familyId }, { revokedAt: new Date() });`],
    ['a migration function body', `await queryRunner.query(${tick}CREATE FUNCTION core.f() RETURNS void AS $$ BEGIN UPDATE core.user_session SET revoked_at = now(); UPDATE core.refresh_token SET revoked_at = now(); END $$ LANGUAGE plpgsql${tick});`],
  ])('revoke order: %s is an offender', (_name, fixture) => {
    expect(revokeOrderOffenders(fixture)).toHaveLength(1);
  });

  it.each([
    ['the required order, raw SQL', `await manager.query(${tick}UPDATE core.refresh_token SET revoked_at = now() WHERE user_id = $1${tick});\nawait manager.query(${tick}UPDATE core.user_session SET revoked_at = now() WHERE user_id = $1${tick});`],
    ['the required order, TypeORM token revoke', `await manager.update(RefreshToken, { familyId }, { revokedAt: new Date() });\nawait manager.update(UserSession, { id: familyId }, { revokedAt: new Date() });`],
    ['the last-seen bump (sets no revoked_at)', `${tick}UPDATE core.user_session SET last_seen_at = now() WHERE id = $1 AND revoked_at IS NULL${tick}`],
    ['prose in a comment', `/**\n * issues ${tick}UPDATE core.user_session SET revoked_at = ...${tick}\n */\n// UPDATE core.user_session SET revoked_at = now()`],
  ])('revoke order: %s is clean', (_name, fixture) => {
    expect(revokeOrderOffenders(fixture)).toEqual([]);
  });

  it.each([
    ['backtick SQL FOR UPDATE', `${tick}SELECT id FROM core.user_session WHERE user_id = $1 FOR UPDATE${tick}`],
    ['single-quoted SQL FOR SHARE', `manager.query('SELECT id FROM core.user_session WHERE user_id = $1 FOR SHARE', [id])`],
    ['double-quoted SQL FOR NO KEY UPDATE', `manager.query("SELECT 1 FROM core.user_session WHERE id = $1 FOR NO KEY UPDATE", [id])`],
    ['TypeORM findOne with lock', `await manager.findOne(UserSession, { where: { userId }, lock: { mode: 'pessimistic_write' } });`],
    ['getRepository(UserSession).find with lock', `await manager.getRepository(UserSession).find({ where: { userId }, lock: { mode: 'pessimistic_read' } });`],
    ['query builder setLock', `await manager.createQueryBuilder(UserSession, 'us').setLock('pessimistic_write').where('us.user_id = :id', { id }).getMany();`],
  ])('session lock: %s is an offender', (_name, fixture) => {
    expect(sessionLockOffenders('some/other.service.ts', fixture)).toHaveLength(1);
  });

  it.each([
    ['a lock narrowed to another table', `${tick}SELECT 1 FROM core.user_session s JOIN core."user" u ON u.id = s.user_id FOR UPDATE OF u${tick}`],
    ['a plain read', `await manager.findOne(UserSession, { where: { id: familyId, userId } });`],
    ['a query builder without a lock', `await manager.createQueryBuilder(UserSession, 'us').where('us.user_id = :id', { id }).getMany();`],
  ])('session lock: %s is clean', (_name, fixture) => {
    expect(sessionLockOffenders('some/other.service.ts', fixture)).toEqual([]);
  });

  it("renew()'s own FOR SHARE in its own file is the one allowed lock", () => {
    expect(sessionLockOffenders(RENEW_FILE, `${tick}SELECT revoked_at FROM core.user_session WHERE id = $1 FOR SHARE${tick}`)).toEqual([]);
    expect(sessionLockOffenders('some/other.service.ts', `${tick}SELECT revoked_at FROM core.user_session WHERE id = $1 FOR SHARE${tick}`)).toHaveLength(1);
  });
});
