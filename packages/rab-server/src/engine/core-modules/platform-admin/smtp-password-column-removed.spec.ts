import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

/**
 * Decision 105 (owner, 2026-12-09): the stored SMTP password is gone. DropSmtpPasswordEncrypted1786723800000 drops
 * core.platform_config.smtp_password_encrypted and its envelope CHECK, so no code in any client or server package may
 * read, write or name it again. Allowed only in:
 *   - migration history (core/migrations/: the column's creation, the CHECK, and the drop itself);
 *   - encrypted-column-envelope.ts, the list frozen with EncryptedColumnEnvelopeChecks1786719960000.
 * Specs and test helpers are not scanned: a few name the old target on purpose, to prove that it is refused.
 */
const REPO = join(__dirname, '..', '..', '..', '..', '..', '..');
const ROOTS = ['packages/rab-server/src', 'packages/rab-worker/src', 'packages/rab-front/src', 'packages/rab-shared/src', 'packages/rab-mobile/lib'];
const PATTERN = /smtp_password_encrypted|smtpPasswordEncrypted|smtp_password_envelope_check|['"`]smtp_password['"`]/;
const ALLOWED = [/^packages\/rab-server\/src\/database\/typeorm\/core\/migrations\//, /^packages\/rab-server\/src\/database\/typeorm\/core\/encrypted-column-envelope\.ts$/];

function files(dir: string): string[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names.flatMap((n) => {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) return n === 'node_modules' || n === 'dist' || n === '__tests__' || n === 'build' ? [] : files(p);
    return /\.(ts|tsx|js|cjs|mjs|dart)$/.test(n) && !/\.(spec|test)\.(ts|tsx|js|cjs|mjs)$/.test(n) && !/_test\.dart$/.test(n) ? [p] : [];
  });
}

describe('Decision 105: nothing reads, writes or names the stored SMTP password', () => {
  it('no source file outside the migration history and the frozen envelope list mentions it', () => {
    const scanned: string[] = [];
    const offenders: string[] = [];
    for (const root of ROOTS) {
      for (const f of files(join(REPO, root))) {
        const rel = relative(REPO, f).split(String.fromCharCode(92)).join('/');
        scanned.push(rel);
        if (ALLOWED.some((a) => a.test(rel))) continue;
        readFileSync(f, 'utf8')
          .split('\n')
          .forEach((line, i) => {
            if (PATTERN.test(line)) offenders.push(`${rel}:${i + 1}`);
          });
      }
    }
    // The scan really ran over the server and the front end (a wrong REPO path would pass vacuously).
    expect(scanned).toContain('packages/rab-server/src/engine/core-modules/platform-admin/admin-panel.service.ts');
    expect(scanned.some((f) => f.startsWith('packages/rab-front/src/'))).toBe(true);
    expect(offenders).toEqual([]);
  });

  it('the allow-list entries exist (a rename must not leave them matching nothing)', () => {
    expect(statSync(join(REPO, 'packages/rab-server/src/database/typeorm/core/encrypted-column-envelope.ts')).isFile()).toBe(true);
    expect(statSync(join(REPO, 'packages/rab-server/src/database/typeorm/core/migrations/1786723800000-DropSmtpPasswordEncrypted.ts')).isFile()).toBe(true);
  });
});
