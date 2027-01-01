import * as fs from 'fs';
import * as path from 'path';

/**
 * Phase D-4 (owner 2027-01-01 03:10, SQL-REVIEW-DB-PRS.md §103 blocker 2): since the busy core tables make version-7 ids,
 * no non-test code in the server, the Worker or @rab/shared may accept only one UUID version. A v4-only check (the ten
 * former `@IsUUID('4')` validators) would turn a valid v7 id into a 400. This scan keeps them from coming back:
 *   - `@IsUUID('<n>')` / `isUUID(x, <n>)` / `ParseUUIDPipe({ version })` pinned to a version;
 *   - a hand-written UUID regex pinned to a version digit in the third group (`-4[0-9a-f]{3}-`, `-[1-5][0-9a-f]{3}-`, ...);
 * and, for the THREAT-MODEL claim that nothing reads a time out of an id (`created_at` is the only time source):
 *   - `uuid_extract_timestamp` (PostgreSQL 17+) in non-test code.
 * Shape-only UUID checks (`[0-9a-f]{4}` in the third group, `@IsUUID()` / `@IsUUID('all')`) are fine.
 */
const REPO_ROOT = path.resolve(__dirname, '../../../../..');
const SCAN_ROOTS = ['packages/rab-server/src', 'packages/rab-worker/src', 'packages/rab-shared/src'];
const EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.cjs', '.mjs', '.sql']);
const SKIP_DIRS = new Set(['node_modules', 'dist', 'dist-cjs', 'dist-esm', '__tests__', '__mocks__', 'test', 'tests', 'fixtures']);
/** Check scripts that ASSERT a version on purpose (they verify v7 / v4 output on a disposable cluster; they validate no input). */
const VERSION_ASSERTING_CHECK_SCRIPTS = new Set(['packages/rab-server/src/database/typeorm/scripts/uuid-v7-majors-check.ts']);
const isTestFile = (file: string) => /\.(spec|test|e2e-spec|integration)\.[cm]?[jt]sx?$/.test(file) || /\.integration\.spec\./.test(file);

const RULES: Array<[string, RegExp]> = [
  ['version-pinned @IsUUID', /\bIsUUID\(\s*['"`]?[1-8]['"`]?\s*[,)]/],
  ['version-pinned isUUID(value, n)', /\bisUUID\([^)]*,\s*['"`]?[1-8]['"`]?\s*\)/],
  ['version-pinned ParseUUIDPipe', /\bParseUUIDPipe\(\s*\{[^}]*\bversion\b/],
  ['version-pinned UUID regex', /\{4\}-(?:[1-8]|\[[1-8]-[1-8]\])\[0-9a-f/i],
  ['time read from a uuid', /\buuid_extract_timestamp\b/i],
];

function* walk(dir: string): Generator<string> {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) yield* walk(path.join(dir, entry.name));
    } else if (EXTENSIONS.has(path.extname(entry.name)) && !isTestFile(entry.name)) {
      yield path.join(dir, entry.name);
    }
  }
}

describe('UUID checks are version-neutral (D-4, v7 row ids)', () => {
  it('the rules catch what they are meant to catch (self-check)', () => {
    const hit = (text: string) => RULES.filter(([, re]) => re.test(text)).map(([name]) => name);
    expect(hit(`@IsUUID('4', { each: true })`)).toEqual(['version-pinned @IsUUID']);
    expect(hit(`@IsUUID("4")`)).toEqual(['version-pinned @IsUUID']);
    expect(hit(`isUUID(value, 4)`)).toEqual(['version-pinned isUUID(value, n)']);
    expect(hit(`new ParseUUIDPipe({ version: '4' })`)).toEqual(['version-pinned ParseUUIDPipe']);
    expect(hit(`/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/`)).toEqual(['version-pinned UUID regex']);
    expect(hit(`/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-/`)).toEqual(['version-pinned UUID regex']);
    expect(hit(`SELECT uuid_extract_timestamp(id)`)).toEqual(['time read from a uuid']);
    for (const ok of [`@IsUUID()`, `@IsUUID('all', { each: true })`, `new ParseUUIDPipe()`, `/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i`]) {
      expect(hit(ok)).toEqual([]);
    }
  });

  it('v7 is used only for the reviewed row ids; session ids, refresh tokens and other secrets keep their random generators', () => {
    // The ONLY callers of newRowId(): row ids of two of the 11 busy tables, chosen by the app and bound as a parameter of an
    // unchanged statement (D-4). Adding a caller is a review decision: it must never be a token, secret or session id.
    const ALLOWED_CALLERS = [
      'packages/rab-server/src/engine/core-modules/auth/services/auth.service.ts', // login_history pre-auth failure rows (x2)
      'packages/rab-server/src/engine/core-modules/auth/services/oauth-sign-in-flow.service.ts', // login_history provider failure row
      'packages/rab-server/src/modules/ai/services/ai-conversation.service.ts', // ai_message assistant turn id
      'packages/rab-server/src/modules/ai/services/ai-continuation.service.ts', // ai_message continuation turn id
    ];
    const callers: Record<string, number> = {};
    for (const root of SCAN_ROOTS) {
      const abs = path.join(REPO_ROOT, root);
      if (!fs.existsSync(abs)) continue;
      for (const file of walk(abs)) {
        const rel = path.relative(REPO_ROOT, file).replace(/\\/g, '/');
        if (rel.endsWith('engine/utils/new-row-id.ts')) continue;
        const text = fs.readFileSync(file, 'utf8');
        const n = (text.match(/\bnewRowId\(\)/g) ?? []).length;
        if (n) callers[rel] = n;
      }
    }
    expect(callers).toEqual({ [ALLOWED_CALLERS[0]]: 2, [ALLOWED_CALLERS[1]]: 1, [ALLOWED_CALLERS[2]]: 1, [ALLOWED_CALLERS[3]]: 1 });

    const read = (rel: string) => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    // The JWT sid / user_session.id stays v4 (owner 03:10): both sid sites still use node:crypto randomUUID().
    expect(read(ALLOWED_CALLERS[0]).match(/const sid = randomUUID\(\);/g)).toHaveLength(2);
    // The refresh token is 32 random bytes (stored hashed), its family id (= the sid) randomUUID(): neither is a row-id default.
    const refresh = read('packages/rab-server/src/engine/core-modules/auth/token/services/refresh-token.service.ts');
    expect(refresh).toContain("const token = randomBytes(32).toString('hex');");
    expect(refresh).toContain('const familyId = params.familyId ?? randomUUID();');
    expect(refresh).not.toMatch(/newRowId|uuid_v7/);
  });

  it('no non-test server, Worker or @rab/shared code pins a UUID version or reads a time from an id', () => {
    const offenders: string[] = [];
    let scanned = 0;
    for (const root of SCAN_ROOTS) {
      const abs = path.join(REPO_ROOT, root);
      if (!fs.existsSync(abs)) continue;
      for (const file of walk(abs)) {
        scanned++;
        if (VERSION_ASSERTING_CHECK_SCRIPTS.has(path.relative(REPO_ROOT, file).replace(/\\/g, '/'))) continue;
        const lines = fs.readFileSync(file, 'utf8').split('\n');
        lines.forEach((line, i) => {
          for (const [name, re] of RULES) if (re.test(line)) offenders.push(`${path.relative(REPO_ROOT, file).replace(/\\/g, '/')}:${i + 1} ${name}`);
        });
      }
    }
    expect(scanned).toBeGreaterThan(500);
    expect(offenders).toEqual([]);
  });
});
