import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

/**
 * #499 security review M1 (2026-12-26; tw-be-SQL-DRAFT.md TW-1b revision 2): ONE lock order for the two session tables.
 *
 * `RefreshTokenService.renew()` locks the refresh_token row, then the user_session row (both FOR SHARE). A revoke that
 * writes user_session FIRST and refresh_token second forms a cycle with a concurrent renewal and deadlocks (40P01) —
 * admin "sign out everywhere", admin MFA reset and password-sign-in-disabled all did. This pins the order across the whole
 * server, so a new revoke path cannot reintroduce it:
 *   1. In every source file, each `UPDATE core.user_session SET revoked_at …` is directly preceded (no other session
 *      revoke in between) by a refresh_token revoke (`UPDATE core.refresh_token SET revoked_at …` or
 *      `manager.update(RefreshToken, …)`).
 *   2. No source file takes a row lock on user_session (`FROM core.user_session … FOR UPDATE|SHARE`) except renew()
 *      itself, which takes it after the token row. A path that locks the session rows first (as the password revocation
 *      did) would reverse the order whatever it writes next.
 * Statement order inside each path is unit-tested separately (session-revoke-lock-order.paths.spec.ts).
 */
const SRC = join(__dirname, '..', '..', '..');

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      if (name === '__tests__' || name === 'migrations' || name === 'node_modules') continue;
      out.push(...sourceFiles(path));
    } else if (name.endsWith('.ts') && !name.endsWith('.spec.ts') && !name.endsWith('.d.ts')) {
      out.push(path);
    }
  }
  return out;
}

const SESSION_REVOKE = /UPDATE core\.user_session\s+SET\s+revoked_at/g;
const TOKEN_REVOKE = /UPDATE core\.refresh_token\s+SET\s+revoked_at|\.update\(RefreshToken,/g;
const files = sourceFiles(SRC).map((path) => ({ path: relative(SRC, path).split(sep).join('/'), text: readFileSync(path, 'utf8') }));

describe('session tables: one lock order (refresh_token, then user_session) everywhere (M1)', () => {
  it('finds the revoke paths it guards (the scan is not vacuous)', () => {
    const once = new RegExp(SESSION_REVOKE.source);
    const withSessionRevoke = files.filter((f) => once.test(f.text)).map((f) => f.path);
    expect(withSessionRevoke).toEqual(
      expect.arrayContaining([
        'engine/core-modules/auth/token/services/refresh-token.service.ts',
        'engine/core-modules/platform-admin/admin-users.service.ts',
        'engine/core-modules/auth/services/mfa-management.service.ts',
        'engine/core-modules/platform-admin/privileged-grant-session-reset.ts',
      ]),
    );
  });

  it('every user_session revoke is directly preceded by a refresh_token revoke in the same file', () => {
    const offenders: string[] = [];
    for (const { path, text } of files) {
      const events = [
        ...[...text.matchAll(SESSION_REVOKE)].map((m) => ({ at: m.index!, kind: 'session' as const })),
        ...[...text.matchAll(TOKEN_REVOKE)].map((m) => ({ at: m.index!, kind: 'token' as const })),
      ].sort((a, b) => a.at - b.at);
      events.forEach((event, i) => {
        if (event.kind === 'session' && events[i - 1]?.kind !== 'token') {
          offenders.push(`${path}:${text.slice(0, event.at).split('\n').length}`);
        }
      });
    }
    expect(offenders).toEqual([]);
  });

  it('only renew() row-locks user_session (FOR SHARE, after the token row); no path locks the session rows first', () => {
    const offenders: string[] = [];
    for (const { path, text } of files) {
      // One SQL statement at a time (a literal may hold a whole function body).
      const statements = (text.match(/`[^`]*`/g) ?? []).flatMap((literal) => literal.replace(/`/g, '').split(';'));
      for (const statement of statements) {
        if (!/FROM core\.user_session\b/.test(statement)) continue;
        // A lock clause naming another table (`FOR UPDATE OF u`) does not lock user_session.
        if (!/\bFOR\s+(NO\s+KEY\s+UPDATE|UPDATE|SHARE|KEY\s+SHARE)\b(?!\s+OF\b)/.test(statement)) continue;
        if (path === 'engine/core-modules/auth/token/services/refresh-token.service.ts' && /WHERE id = \$1 FOR SHARE\s*$/.test(statement)) continue;
        offenders.push(`${path}: ${statement.trim().slice(0, 80).replace(/\s+/g, ' ')}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
