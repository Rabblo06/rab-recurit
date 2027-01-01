import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { IsUUID, validateSync } from 'class-validator';
import { v4 as uuidv4, v7 as uuidv7 } from 'uuid';

/**
 * D-5 (owner, 2027-01-01): app-made ids of configuration-like rows become UUID v7 (the uuid package), like Twenty. The owner's
 * rule: "No ID that's used as a secret or token changes (session IDs, reset tokens, invite tokens, recovery codes stay
 * random)". This spec pins that every secret, token and session-id generator still draws from its random source, that none
 * of them takes a v7 value, and that the server's UUID validators accept v7 as well as v4.
 */
const SRC = join(__dirname, '..', '..');
const read = (rel: string) => readFileSync(join(SRC, rel), 'utf8');
const V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** [file, the random-source expression that must still be there, how many times]. */
const SECRET_SOURCES: ReadonlyArray<readonly [string, RegExp, number]> = [
  ['engine/core-modules/auth/services/auth.service.ts', /const sid = randomUUID\(\);/g, 2], // the JWT sid / user_session.id
  ['engine/core-modules/auth/token/services/refresh-token.service.ts', /const familyId = params\.familyId \?\? randomUUID\(\);/g, 1],
  ['engine/core-modules/auth/token/services/refresh-token.service.ts', /const token = randomBytes\(32\)/g, 1],
  ['engine/core-modules/auth/token/services/password-reset-token.service.ts', /const token = randomBytes\(32\)/g, 1],
  ['engine/core-modules/auth/services/account-invite.service.ts', /const token = randomBytes\(32\)/g, 1],
  ['modules/membership/services/member-invitation.service.ts', /const token = randomBytes\(32\)/g, 1],
  ['modules/identity/services/own-email-change.service.ts', /const token = randomBytes\(32\)/g, 2],
  ['engine/core-modules/auth/mfa/recovery-codes.ts', /CROCKFORD\[randomInt\(CROCKFORD\.length\)\]/g, 2],
  ['engine/core-modules/auth/mfa/totp.ts', /randomBytes\(TOTP_SECRET_BYTES\)/g, 1],
  ['engine/core-modules/auth/services/mfa-challenge.service.ts', /randomBytes\(32\)\.toString\('base64url'\)/g, 1],
  ['engine/core-modules/auth/login-handoff/login-handoff.service.ts', /randomBytes\(32\)\.toString\('base64url'\)/g, 1],
  ['engine/core-modules/auth/services/oauth-transaction-state.service.ts', /randomBytes\((16|32)\)\.toString\('base64url'\)/g, 4],
  ['modules/ai/services/ai-turn-runner.service.ts', /const leaseToken = randomUUID\(\);/g, 1],
  ['engine/core-modules/storage/file.service.ts', /\$\{randomUUID\(\)\}\.\$\{input\.ext\}/g, 1], // unguessable object-key suffix
];

describe('D-5: secrets, tokens and session ids stay random (never UUID v7)', () => {
  it.each(SECRET_SOURCES)('%s still uses %s', (file, pattern, times) => {
    expect(read(file).match(pattern)?.length ?? 0).toBe(times);
  });

  it('no secret, token, session id, nonce or token family is assigned from a v7 call in any of those files', () => {
    const files = [...new Set(SECRET_SOURCES.map(([f]) => f))];
    const offenders = files.filter((f) => /\b\w*(token|Token|secret|Secret|sid|Sid|nonce|Nonce|familyId|Verifier)\w*\s*=\s*[^;\n]*\b(v7|uuidv7)\s*\(/.test(read(f)));
    expect(offenders).toEqual([]);
  });

  // auth.service.ts, file.service.ts and ai-turn-runner.service.ts also make ordinary row ids (D-4 may give those v7), so only
  // the pattern tests above cover them.
  it('the files that make only secrets do not import the uuid package at all', () => {
    const secretOnly = SECRET_SOURCES.map(([f]) => f).filter((f) => !/(auth|file|ai-turn-runner)\.service\.ts$/.test(f));
    expect(secretOnly.filter((f) => /from 'uuid'/.test(read(f)))).toEqual([]);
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
