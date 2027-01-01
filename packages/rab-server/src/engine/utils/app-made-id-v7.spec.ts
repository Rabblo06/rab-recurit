import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { IsUUID, validateSync } from 'class-validator';
import { v4 as uuidv4, v7 as uuidv7 } from 'uuid';

/**
 * D-5 (owner, 2027-01-01): app-made ids of configuration-like rows become UUID v7 (the uuid package), like Twenty. The owner's
 * rule: "No ID that's used as a secret or token changes (session IDs, reset tokens, invite tokens, recovery codes stay
 * random)". This spec pins that every secret, token and session-id generator listed below still draws from node:crypto, that
 * none of them takes a v7 value (by any name), and that the server's UUID validators accept v7 as well as v4.
 */
const SRC = join(__dirname, '..', '..');
const read = (rel: string) => readFileSync(join(SRC, rel), 'utf8');
const V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** [file, the random-source expression that must still be there, how many times]. */
const SECRET_SOURCES: ReadonlyArray<readonly [string, RegExp, number]> = [
  ['engine/core-modules/auth/services/auth.service.ts', /const sid = randomUUID\(\);/g, 2], // the JWT sid / user_session.id
  ['engine/core-modules/auth/token/services/refresh-token.service.ts', /const familyId = params\.familyId \?\? randomUUID\(\);/g, 1],
  ['engine/core-modules/auth/token/services/refresh-token.service.ts', /const token = randomBytes\(32\)/g, 1],
  ['engine/core-modules/auth/token/services/refresh-token.service.ts', /const webSessionToken = [^\n]*\$\{randomBytes\(32\)\.toString\('base64url'\)\}/g, 1],
  ['engine/core-modules/auth/token/services/password-reset-token.service.ts', /const token = randomBytes\(32\)/g, 1],
  ['engine/core-modules/auth/services/account-invite.service.ts', /const token = randomBytes\(32\)/g, 1],
  ['modules/membership/services/member-invitation.service.ts', /const token = randomBytes\(32\)/g, 1],
  ['modules/identity/services/own-email-change.service.ts', /const token = randomBytes\(32\)/g, 2],
  ['modules/manager/services/organisation-onboarding.service.ts', /const token = randomBytes\(32\)/g, 1],
  ['modules/reports/services/report-export.service.ts', /const token = randomBytes\(32\)/g, 1],
  ['engine/core-modules/auth/mfa/recovery-codes.ts', /CROCKFORD\[randomInt\(CROCKFORD\.length\)\]/g, 2],
  ['engine/core-modules/auth/mfa/totp.ts', /randomBytes\(TOTP_SECRET_BYTES\)/g, 1],
  ['engine/core-modules/auth/services/mfa-challenge.service.ts', /randomBytes\(32\)\.toString\('base64url'\)/g, 1],
  ['engine/core-modules/auth/login-handoff/login-handoff.service.ts', /randomBytes\(32\)\.toString\('base64url'\)/g, 1],
  ['engine/core-modules/auth/services/oauth-transaction-state.service.ts', /randomBytes\((16|32)\)\.toString\('base64url'\)/g, 4], // PKCE verifier, nonce, browser secret, handoff secret
  ['modules/ai/services/ai-turn-runner.service.ts', /const leaseToken = randomUUID\(\);/g, 1],
  ['engine/core-modules/storage/file.service.ts', /\$\{randomUUID\(\)\}\.\$\{input\.ext\}/g, 1], // unguessable object-key suffix
  ['modules/offer/services/offer.service.ts', /const batchId = randomUUID\(\);/g, 7],
  ['modules/offer/services/offer.service.ts', /const reference = randomUUID\(\);/g, 1],
  ['engine/observability/request-context.middleware.ts', /const requestId = randomUUID\(\);/g, 1],
];
const FILES = [...new Set(SECRET_SOURCES.map(([f]) => f))];
/** These also make ordinary row ids that D-4 may turn into v7, so they may import uuid, but never under a crypto name. */
const MIXED = /(auth|file|ai-turn-runner)\.service\.ts$/;

/** Problems in one source file: a random source not from node:crypto, a uuid import aliased to a crypto name, a v7 token. */
function secretSourceProblems(src: string, mixedPurpose: boolean): string[] {
  const out: string[] = [];
  const uuidImport = /(?:import\s*\{([^}]*)\}\s*from\s*|require\s*\(\s*)['"]uuid['"]/g;
  for (const m of src.matchAll(uuidImport)) {
    if (!mixedPurpose) out.push('imports uuid');
    if (/\bas\s+(randomUUID|randomBytes|randomInt)\b/.test(m[1] ?? '')) out.push('aliases uuid to a node:crypto name');
  }
  if (/\b(randomUUID|randomBytes|randomInt)\s*[:=]/.test(src)) out.push('redefines a node:crypto name');
  const used = ['randomUUID', 'randomBytes', 'randomInt'].filter((n) => new RegExp(`\\b${n}\\s*\\(`).test(src));
  const fromCrypto = [...src.matchAll(/import\s*\{([^}]*)\}\s*from\s*['"](?:node:)?crypto['"]/g)].flatMap((m) => m[1]!.split(',').map((s) => s.trim()));
  for (const n of used) if (!fromCrypto.includes(n)) out.push(`${n} is not imported from node:crypto`);
  if (/\b\w*(token|Token|secret|Secret|sid|Sid|nonce|Nonce|familyId|Verifier|reference|batchId|requestId)\w*\s*[:=]\s*[^;\n]*\b(v7|uuidv7)\s*\(/.test(src)) {
    out.push('a token-like value is assigned from a v7 call');
  }
  return out;
}

describe('D-5: secrets, tokens and session ids stay random (never UUID v7)', () => {
  it.each(SECRET_SOURCES)('%s still uses %s', (file, pattern, times) => {
    expect(read(file).match(pattern)?.length ?? 0).toBe(times);
  });

  it('every listed file draws its randomness from node:crypto, and none takes a v7 value under any name', () => {
    const offenders = FILES.flatMap((f) => secretSourceProblems(read(f), MIXED.test(f)).map((p) => `${f}: ${p}`));
    expect(offenders).toEqual([]);
  });

  it('the checker catches the bypasses (fixtures)', () => {
    expect(secretSourceProblems(`import { v7 as randomUUID } from 'uuid';\nconst sid = randomUUID();`, true)).toEqual(
      expect.arrayContaining(['aliases uuid to a node:crypto name', 'randomUUID is not imported from node:crypto']),
    );
    expect(secretSourceProblems(`import { v7 as uuidv7 } from "uuid";\nconst x = { token: uuidv7() };`, false)).toEqual(
      expect.arrayContaining(['imports uuid', 'a token-like value is assigned from a v7 call']),
    );
    expect(secretSourceProblems(`const { v7 } = require('uuid');\nconst familyId = v7();`, false)).toEqual(
      expect.arrayContaining(['imports uuid', 'a token-like value is assigned from a v7 call']),
    );
    expect(secretSourceProblems(`import { randomBytes } from 'node:crypto';\nconst token = randomBytes(32).toString('hex');`, false)).toEqual([]);
  });
});

describe('D-5: the server UUID validators accept v7 as well as v4', () => {
  class Body {
    @IsUUID()
    id!: string;
  }
  const errors = (id: string) => validateSync(Object.assign(new Body(), { id })).length;

  it('@IsUUID() (any version) accepts v7 and v4 and still refuses a non-UUID', () => {
    const v7 = uuidv7();
    expect(v7).toMatch(V7);
    expect(errors(v7)).toBe(0);
    expect(errors(uuidv4())).toBe(0);
    expect(errors('not-a-uuid')).toBe(1);
  });
});
