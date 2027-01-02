/**
 * H250: the db-setup hand-over (db-target.ts). Pure: no database, no file. The denial cases are the fail-closed rules the
 * start scripts rely on: rab-api / rab-worker refuse a missing, empty or malformed hand-over and never build a URL from it.
 */
import { checkDbTargetLine, DB_TARGET_MAX_BYTES, DB_TARGET_MESSAGES, DbTargetError, dbTargetFromAdminUrl, ownerUrlFromDbTarget } from './db-target';
import { deriveOwnerPassword, OneUrlConfigError, planOneUrl } from './one-url';
import { parsePgUrl } from '../postgres/pg-url-policy';

const SECRET = `${'s'.repeat(32)}-one-url-golden`;
const ADMIN_PW = 'ADMINSENTINEL0123456789';
const ADMIN_URL = `postgresql://doadmin:${ADMIN_PW}@db-a1.example.ondigitalocean.com:25060/crewflow?sslmode=verify-full`;
const TARGET = 'postgresql://db-a1.example.ondigitalocean.com:25060/crewflow?sslmode=verify-full';

function refusedWith(fn: () => unknown, message: string): void {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(DbTargetError);
    expect((error as Error).message).toBe(message);
    for (const value of [ADMIN_PW, 'ondigitalocean', 'db-a1', SECRET, 'doadmin', deriveOwnerPassword(SECRET)]) expect((error as Error).message).not.toContain(value);
    return;
  }
  throw new Error('expected a DbTargetError');
}

describe('dbTargetFromAdminUrl (db-setup writes it)', () => {
  it('keeps host, port, database and options, and drops the login and the password', () => {
    const line = dbTargetFromAdminUrl(ADMIN_URL);
    expect(line).toBe(TARGET);
    expect(line).not.toContain('doadmin');
    expect(line).not.toContain(ADMIN_PW);
    expect(line).not.toContain('@');
  });

  it('round trip: the URL rab-api builds from the hand-over is exactly the crewflow_owner URL db-setup set up', () => {
    const plan = planOneUrl({ PG_DATABASE_URL: ADMIN_URL, APP_SECRET: SECRET });
    if (plan.mode !== 'one-url') throw new Error('expected one-URL mode');
    expect(ownerUrlFromDbTarget(dbTargetFromAdminUrl(plan.adminUrl), SECRET)).toBe(plan.ownerUrl);
  });

  it('the bundled superuser URL reduces to the bundled host', () => {
    expect(dbTargetFromAdminUrl('postgresql://postgres:0123456789abcdef0123456789abcdef@db:5432/crewflow?sslmode=verify-full')).toBe(
      'postgresql://db:5432/crewflow?sslmode=verify-full',
    );
  });

  it('DENIAL: an unparseable admin URL is refused with a value-free line', () => {
    refusedWith(() => dbTargetFromAdminUrl('not a url'), DB_TARGET_MESSAGES.adminUnusable);
  });
});

describe('ownerUrlFromDbTarget (rab-api / rab-worker build their own crewflow_owner URL)', () => {
  it('builds crewflow_owner + the password derived from APP_SECRET + the same database', () => {
    const owner = parsePgUrl(ownerUrlFromDbTarget(TARGET, SECRET), 'PG_DATABASE_URL');
    expect(owner.user).toBe('crewflow_owner');
    expect(owner.password).toBe(deriveOwnerPassword(SECRET));
    expect(owner.host).toBe('db-a1.example.ondigitalocean.com');
    expect(owner.port).toBe(25060);
    expect(owner.database).toBe('crewflow');
    expect(owner.sslmode).toBe('verify-full');
  });

  it('a different APP_SECRET gives a different password (the API then fails to log in: 28P01, refused)', () => {
    expect(ownerUrlFromDbTarget(TARGET, `${'t'.repeat(32)}-other-secret-value`)).not.toBe(ownerUrlFromDbTarget(TARGET, SECRET));
  });

  it.each([
    ['empty', undefined],
    ['short', 'x'.repeat(31)],
    ['whitespace-padded', ` ${SECRET}`],
    ['weak', 'a'.repeat(40)],
  ])('DENIAL: a %s APP_SECRET is refused before any URL is built', (_label, secret) => {
    expect(() => ownerUrlFromDbTarget(TARGET, secret)).toThrow(OneUrlConfigError);
  });
});

describe('checkDbTargetLine: fail closed on a malformed hand-over', () => {
  it.each([
    ['empty', '', DB_TARGET_MESSAGES.empty],
    ['too long', `postgresql://db:5432/${'a'.repeat(DB_TARGET_MAX_BYTES)}`, DB_TARGET_MESSAGES.tooLong],
    ['another scheme', 'mysql://db:3306/crewflow', DB_TARGET_MESSAGES.shape],
    ['two lines', `${TARGET}\npostgresql://evil:5432/crewflow`, DB_TARGET_MESSAGES.shape],
    ['surrounding blank', ` ${TARGET}`, DB_TARGET_MESSAGES.shape],
    ['a fragment', `${TARGET}#x`, DB_TARGET_MESSAGES.shape],
    ['no host', 'postgresql:///crewflow', DB_TARGET_MESSAGES.shape],
    ['a login', 'postgresql://doadmin@db-a1.example.ondigitalocean.com:25060/crewflow?sslmode=verify-full', DB_TARGET_MESSAGES.userinfo],
    ['a login and password', `postgresql://doadmin:${ADMIN_PW}@db-a1.example.ondigitalocean.com:25060/crewflow`, DB_TARGET_MESSAGES.userinfo],
    ['a target-override query', 'postgresql://db:5432/crewflow?host=evil', DB_TARGET_MESSAGES.unparseable],
    ['a TLS-override query', 'postgresql://db:5432/crewflow?sslrootcert=/etc/passwd', DB_TARGET_MESSAGES.unparseable],
    ['no database', 'postgresql://db:5432/', DB_TARGET_MESSAGES.unparseable],
    ['a role option (the URL policy refuses it for a non-local host)', 'postgresql://db:5432/crewflow?options=-c%20role%3Dcrewflow', DB_TARGET_MESSAGES.unparseable],
    // The URL policy refuses a role option for a runtime URL on any host; db-target.ts's own roleOption check is a second layer.
    ['a role option (a local host)', 'postgresql://localhost:5432/crewflow?options=-c%20role%3Dcrewflow', DB_TARGET_MESSAGES.unparseable],
    ['a transaction pooler (Neon -pooler host)', 'postgresql://ep-cool-a1-pooler.eu-central-1.aws.neon.tech:5432/crewflow?sslmode=verify-full', DB_TARGET_MESSAGES.pooler],
  ])('DENIAL: %s', (_label, line, message) => {
    refusedWith(() => checkDbTargetLine(line), message);
    refusedWith(() => ownerUrlFromDbTarget(line, SECRET), message);
  });
});

describe('H250 security review LOW-2: the hand-over directory holds only the hand-over', () => {
  it('allows the hand-over and db-setup temp files only', () => {
    const { isAllowedDbTargetEntry } = jest.requireActual('./db-target') as typeof import('./db-target');
    expect(isAllowedDbTargetEntry('target')).toBe(true);
    expect(isAllowedDbTargetEntry('.target.0123456789abcdef.tmp')).toBe(true);
    for (const name of ['owner-password', 'target.json', '.target.1.tmp', 'target.bak', '.target.0123456789ABCDEF.tmp', 'TARGET', 'target/']) {
      expect(isAllowedDbTargetEntry(name)).toBe(false);
    }
  });
});
