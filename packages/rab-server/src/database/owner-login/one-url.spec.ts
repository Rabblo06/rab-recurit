/**
 * One-URL plan §2 (Stream 2 PR 3): the derived crewflow_owner password, the mode decision, the in-place swap and the fixed,
 * value-free refusals (H41 and H42 stubs included). Pure: no database.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

import { parsePgUrl } from '../postgres/pg-url-policy';
import {
  applyOneUrlEnv,
  deriveOwnerPassword,
  isOneUrlSourceValue,
  ONE_URL_CONFLICTING_SETTINGS,
  ONE_URL_MESSAGES,
  ONE_URL_PASSWORD_INFO,
  ONE_URL_RESERVED_LOGINS,
  ONE_URL_SOURCE_DIGEST_ENV,
  OneUrlConfigError,
  oneUrlNotSwappedProblem,
  oneUrlSourceDigestHex,
  planOneUrl,
  resetOneUrlStateForTests,
} from './one-url';
import { PgConfigError, resolvePgEnvironment } from '../postgres/pg-config';
import { isStrongOwnerPassword } from './owner-credential';
import { OWNER_APP_PASSWORD_PATTERN } from '../typeorm/scripts/owner-login/owner-bootstrap';

const SECRET = `${'s'.repeat(32)}-one-url-golden`;
const ADMIN_PW = 'ADMINSENTINEL0123456789';
const ADMIN_URL = `postgresql://doadmin:${ADMIN_PW}@db-a1.example.ondigitalocean.com:25060/crewflow?sslmode=verify-full`;
const base = (extra: Record<string, string | undefined> = {}): Record<string, string | undefined> => ({ PG_DATABASE_URL: ADMIN_URL, APP_SECRET: SECRET, ...extra });

function refusal(fn: () => unknown): OneUrlConfigError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(OneUrlConfigError);
    return error as OneUrlConfigError;
  }
  throw new Error('expected a OneUrlConfigError');
}

/** No refusal text may carry a value: not the admin password, the host, the secret or the derived password. */
function expectValueFree(message: string): void {
  for (const value of [ADMIN_PW, 'ondigitalocean', 'db-a1', SECRET, 'doadmin', deriveOwnerPassword(SECRET)]) expect(message).not.toContain(value);
}

afterEach(() => resetOneUrlStateForTests());

/** The derived crewflow_owner URL of ADMIN_URL + SECRET (planOneUrl's own result). */
function planOneUrlOwnerUrl(): string {
  const plan = planOneUrl(base());
  if (plan.mode !== 'one-url') throw new Error('expected one-URL mode');
  return plan.ownerUrl;
}

describe('deriveOwnerPassword (plan §2.3)', () => {
  it('is HKDF-SHA256(APP_SECRET, label v1), 32 bytes, base64url: the golden vector', () => {
    expect(ONE_URL_PASSWORD_INFO).toBe('crewflow:database:crewflow_owner-password:v1');
    expect(deriveOwnerPassword(SECRET)).toBe('nq4DQiMU4gnrIVG6srhs27NIcrkd5MjdI3sYDL5y5TY');
  });

  it('is deterministic (nothing stored), strong, and fits the bootstrap charset', () => {
    const a = deriveOwnerPassword(SECRET);
    expect(deriveOwnerPassword(SECRET)).toBe(a);
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(OWNER_APP_PASSWORD_PATTERN.test(a)).toBe(true);
    expect(isStrongOwnerPassword(a)).toBe(true);
  });

  it('rotating APP_SECRET rotates the password', () => {
    expect(deriveOwnerPassword(`${SECRET}-rotated`)).not.toBe(deriveOwnerPassword(SECRET));
  });

  it('DENIAL (security review F1 of #493): a weak or placeholder APP_SECRET is refused in every environment, before it can become the owner password', () => {
    for (const secret of ['x'.repeat(40), 'change-me-change-me-change-me-change-me', 'abcdabcdabcdabcdabcdabcdabcdabcdabcd', `your-app-secret-${'0123456789'.repeat(3)}`]) {
      const error = refusal(() => deriveOwnerPassword(secret));
      expect(error.message).toBe(ONE_URL_MESSAGES.appSecretWeak);
      expect(error.message).not.toContain(secret);
    }
  });

  it('DENIAL: a missing, blank or short APP_SECRET is refused with a clear, value-free line', () => {
    for (const secret of [undefined, null, '', '   ', 'x'.repeat(31)]) {
      const error = refusal(() => deriveOwnerPassword(secret as string));
      expect(error.message).toBe(ONE_URL_MESSAGES.appSecretMissing);
    }
  });
});

describe('planOneUrl: when one-URL mode applies', () => {
  it('pass-through: no URL, an unparseable URL, crewflow_owner (today), or any schema role', () => {
    expect(planOneUrl({ APP_SECRET: SECRET }).mode).toBe('pass-through');
    expect(planOneUrl(base({ PG_DATABASE_URL: 'not a url' })).mode).toBe('pass-through');
    for (const login of ONE_URL_RESERVED_LOGINS) {
      expect(planOneUrl(base({ PG_DATABASE_URL: ADMIN_URL.replace('doadmin:', `${login}:`) })).mode).toBe('pass-through');
    }
    expect(ONE_URL_RESERVED_LOGINS).toEqual(['crewflow_owner', 'rab_owner', 'rab_app', 'rab_secure_owner', 'crewflow', 'crewflow_app', 'crewflow_worker']);
  });

  it('one-URL: an admin login becomes crewflow_owner with the derived password, same host, port, database and query', () => {
    const plan = planOneUrl(base());
    expect(plan.mode).toBe('one-url');
    if (plan.mode !== 'one-url') return;
    const owner = parsePgUrl(plan.ownerUrl, 'PG_DATABASE_URL');
    const admin = parsePgUrl(ADMIN_URL, 'PG_DATABASE_URL');
    expect(owner.user).toBe('crewflow_owner');
    expect(owner.password).toBe(deriveOwnerPassword(SECRET));
    expect([owner.host, owner.port, owner.database, owner.sslmode]).toEqual([admin.host, admin.port, admin.database, admin.sslmode]);
    expect(plan.adminUrl).toBe(ADMIN_URL);
    // Both URLs are non-enumerable: a stray JSON.stringify or log of the plan prints neither.
    expect(JSON.stringify(plan)).toBe('{"mode":"one-url"}');
    expect(Object.keys(plan)).toEqual(['mode']);
  });

  it('DENIAL (owner decision H41): a transaction-pooler shape is refused in every environment, never rewritten', () => {
    for (const env of [{}, { NODE_ENV: 'production' }, { NODE_ENV: 'development' }, { NODE_ENV: 'test' }]) {
      const error = refusal(() => planOneUrl(base({ ...env, PG_DATABASE_URL: ADMIN_URL.replace(':25060/', ':25061/') })));
      expect(error.message).toBe(ONE_URL_MESSAGES.transactionPooler);
      expect(error.message).toContain('Owner decision H41: never rewritten.');
      expectValueFree(error.message);
    }
  });

  it('DENIAL: every retired db-setup setting is refused in one-URL mode, CREWFLOW_ROTATE_APP_PASSWORD too (H42: one-URL resets by itself)', () => {
    expect(ONE_URL_CONFLICTING_SETTINGS).toEqual(['PG_ADMIN_URL', 'PG_ADMIN_DIRECT_URL', 'PG_DATABASE_SESSION_URL', 'CREWFLOW_ROTATE_APP_PASSWORD']);
    for (const name of ONE_URL_CONFLICTING_SETTINGS) {
      const error = refusal(() => planOneUrl(base({ [name]: name === 'CREWFLOW_ROTATE_APP_PASSWORD' ? '1' : ADMIN_URL })));
      expect(error.message).toBe(ONE_URL_MESSAGES.conflictingSetting(name));
      expectValueFree(error.message);
    }
    expect(ONE_URL_MESSAGES.conflictingSetting('CREWFLOW_ROTATE_APP_PASSWORD')).toContain('(H42)');
    expect(ONE_URL_MESSAGES.conflictingSetting('CREWFLOW_ROTATE_APP_PASSWORD')).not.toContain('TODO-OWNER');
    // Blank = unset (the compose pin PG_ADMIN_URL="").
    expect(planOneUrl(base({ PG_ADMIN_URL: '', CREWFLOW_ROTATE_APP_PASSWORD: '' })).mode).toBe('one-url');
  });

  it('DENIAL: a look-alike of a Crewflow role name in another letter case is never taken as an admin login', () => {
    for (const login of ['Crewflow_App', 'CREWFLOW_OWNER', 'Rab_Secure_Owner']) {
      const error = refusal(() => planOneUrl(base({ PG_DATABASE_URL: ADMIN_URL.replace('doadmin:', `${login}:`) })));
      expect(error.message).toBe(ONE_URL_MESSAGES.lookAlikeLogin);
    }
  });

  it('DENIAL: an admin login without a usable APP_SECRET is refused before anything else happens', () => {
    for (const secret of [undefined, '', 'short']) {
      const error = refusal(() => planOneUrl(base({ APP_SECRET: secret })));
      expect(error.message).toBe(ONE_URL_MESSAGES.appSecretMissing);
    }
  });
});

describe('applyOneUrlEnv: the in-place swap', () => {
  it('replaces PG_DATABASE_URL with the crewflow_owner URL and keeps only a digest of the admin URL', () => {
    const env = base();
    const applied = applyOneUrlEnv(env);
    expect(applied.mode).toBe('one-url');
    expect(applied.adminUrl).toBeUndefined();
    expect(parsePgUrl(env.PG_DATABASE_URL as string, 'PG_DATABASE_URL').user).toBe('crewflow_owner');
    expect(Object.values(env).some((value) => value?.includes(ADMIN_PW))).toBe(false);
    expect(isOneUrlSourceValue(ADMIN_URL)).toBe(true);
    expect(isOneUrlSourceValue(` ${ADMIN_URL} `)).toBe(true);
    expect(isOneUrlSourceValue(env.PG_DATABASE_URL)).toBe(false);
    expect(isOneUrlSourceValue('')).toBe(false);
  });

  it('returns the admin URL only to a caller that asks for it (the migrate child), non-enumerable', () => {
    const applied = applyOneUrlEnv(base(), { keepAdminUrl: true });
    expect(applied.adminUrl).toBe(ADMIN_URL);
    expect(JSON.stringify(applied)).toBe('{"mode":"one-url"}');
  });

  it('pass-through leaves the environment byte for byte and records nothing', () => {
    const url = ADMIN_URL.replace('doadmin:', 'crewflow_owner:');
    const env = base({ PG_DATABASE_URL: url });
    expect(applyOneUrlEnv(env).mode).toBe('pass-through');
    expect(env.PG_DATABASE_URL).toBe(url);
    expect(isOneUrlSourceValue(url)).toBe(false);
  });

  it('a refusal changes nothing', () => {
    const env = base({ PG_ADMIN_URL: ADMIN_URL });
    refusal(() => applyOneUrlEnv(env));
    expect(env.PG_DATABASE_URL).toBe(ADMIN_URL);
    expect(isOneUrlSourceValue(ADMIN_URL)).toBe(false);
  });
});

describe('one-url-env.ts: the side-effect import of every runtime entrypoint', () => {
  const saved = { ...process.env };
  afterEach(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  });

  it('DENIAL (H250): an admin login is refused (exit 64, one value-free line), never swapped: only db-setup holds the admin URL', () => {
    process.env.PG_DATABASE_URL = ADMIN_URL;
    process.env.APP_SECRET = SECRET;
    delete process.env.PG_ADMIN_URL;
    const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const exit = jest.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    try {
      jest.isolateModules(() => {
        require('./one-url-env'); // eslint-disable-line @typescript-eslint/no-require-imports
      });
      expect(exit).toHaveBeenCalledWith(64);
      expect(process.env.PG_DATABASE_URL).toBe(ADMIN_URL);
      const printed = error.mock.calls.map((c) => String(c[0])).join('\n');
      expect(printed).toContain(ONE_URL_MESSAGES.adminLoginInRuntime);
      expectValueFree(printed);
    } finally {
      error.mockRestore();
      exit.mockRestore();
    }
  });

  it('a crewflow_owner URL passes through unchanged, without a refusal', () => {
    const ownerUrl = planOneUrlOwnerUrl();
    process.env.PG_DATABASE_URL = ownerUrl;
    process.env.APP_SECRET = SECRET;
    const exit = jest.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    try {
      jest.isolateModules(() => {
        require('./one-url-env'); // eslint-disable-line @typescript-eslint/no-require-imports
      });
      expect(exit).not.toHaveBeenCalled();
      expect(process.env.PG_DATABASE_URL).toBe(ownerUrl);
    } finally {
      exit.mockRestore();
    }
  });

  it('DENIAL: a refusal prints one value-free line and exits 64 before anything connects', () => {
    process.env.PG_DATABASE_URL = ADMIN_URL.replace(':25060/', ':25061/');
    process.env.APP_SECRET = SECRET;
    const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const exit = jest.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    try {
      jest.isolateModules(() => {
        require('./one-url-env'); // eslint-disable-line @typescript-eslint/no-require-imports
      });
      expect(exit).toHaveBeenCalledWith(64);
      const printed = error.mock.calls.map((c) => String(c[0])).join('\n');
      expect(printed).toContain('Owner decision H41: never rewritten.');
      expectValueFree(printed);
    } finally {
      error.mockRestore();
      exit.mockRestore();
    }
  });
});

describe('every runtime entrypoint loads one-url-env.ts before anything reads PG_DATABASE_URL', () => {
  const SRC = path.resolve(__dirname, '..', '..');
  const WORKER_SRC = path.resolve(SRC, '..', '..', 'rab-worker', 'src');
  const ENTRYPOINTS: Array<[string, string]> = [
    ['the API (main.ts)', path.join(SRC, 'main.ts')],
    ['the owner CLI one-off (command/main.ts)', path.join(SRC, 'command', 'main.ts')],
    ['the read-only pending-migration check', path.join(SRC, 'database', 'typeorm', 'scripts', 'check-pending-migrations.ts')],
    ['the operator db:doctor', path.join(SRC, 'database', 'typeorm', 'scripts', 'db-doctor.ts')],
    ['the Worker (rab-worker main.ts)', path.join(WORKER_SRC, 'main.ts')],
    ['the scheduler registration (register-schedulers.ts)', path.join(WORKER_SRC, 'register-schedulers.ts')],
  ];
  it.each(ENTRYPOINTS)('%s: the one-url-env import comes before every other import except the early-boot guard, dotenv and reflect-metadata', (_label, file) => {
    const imports = fs
      .readFileSync(file, 'utf8')
      .split('\n')
      .filter((line) => /^import\s/.test(line));
    const at = imports.findIndex((line) => /(owner-login|worker-shared)\/one-url-env'/.test(line));
    expect(at).toBeGreaterThanOrEqual(0);
    const before = imports.slice(0, at);
    expect(before.every((line) => /early-boot-signal-guard'|'dotenv\/config'|'reflect-metadata'/.test(line))).toBe(true);
  });

  it('the CLI one-off: after the swap the URL policy resolves crewflow_owner only (the admin login is never a connection target)', () => {
    // command/main.ts resolves its database through resolvePgEnvironmentCached(process.env) after this import; the same
    // pure resolution here proves the only login it can connect as is crewflow_owner.
    const { resolvePgEnvironment } = require('../postgres/pg-config'); // eslint-disable-line @typescript-eslint/no-require-imports
    const env = base({ NODE_ENV: 'test', DB_TARGET: 'test', PG_DATABASE_URL: `postgresql://doadmin:${ADMIN_PW}@127.0.0.1:5432/rab_test` });
    applyOneUrlEnv(env);
    const resolved = resolvePgEnvironment(env, { processRole: 'cli' });
    expect(resolved.primary.target.user).toBe('crewflow_owner');
    expect(resolved.primary.target.password).toBe(deriveOwnerPassword(SECRET));
    expect(JSON.stringify(resolved)).not.toContain(ADMIN_PW);
  });
});

describe('security review of #493, I2: APP_SECRET with surrounding whitespace is refused, never trimmed', () => {
  it.each([
    ['a leading space', ` ${SECRET}`],
    ['a trailing CR (an env file written on Windows)', `${SECRET}\r`],
    ['a trailing newline', `${SECRET}\n`],
    ['a leading tab', `\t${SECRET}`],
  ])('DENIAL: %s', (_label, secret) => {
    const error = refusal(() => deriveOwnerPassword(secret));
    expect(error.message).toBe(ONE_URL_MESSAGES.appSecretWhitespace);
    expectValueFree(error.message);
    expect(refusal(() => planOneUrl(base({ APP_SECRET: secret }))).message).toBe(ONE_URL_MESSAGES.appSecretWhitespace);
  });

  it('whitespace inside the secret is part of it (only the ends are refused)', () => {
    expect(isStrongOwnerPassword(deriveOwnerPassword(`${SECRET.slice(0, 10)} ${SECRET.slice(10)}`))).toBe(true);
  });
});

describe('security review of #493, L1: the start scripts swap before exec and carry only the digest', () => {
  it('the digest is the SHA-256 of the admin URL, 64 lower-case hex, and never the URL', () => {
    const hex = oneUrlSourceDigestHex(ADMIN_URL);
    expect(hex).toMatch(/^[0-9a-f]{64}$/);
    expect(hex).toBe(oneUrlSourceDigestHex(` ${ADMIN_URL} `));
    expect(hex).not.toContain(ADMIN_PW);
  });

  it('after the swap, the carried digest keeps the .env-file check working; the process sees only crewflow_owner', () => {
    const plan = planOneUrl(base()) as Extract<ReturnType<typeof planOneUrl>, { mode: 'one-url' }>;
    const env = { APP_SECRET: SECRET, PG_DATABASE_URL: plan.ownerUrl, [ONE_URL_SOURCE_DIGEST_ENV]: oneUrlSourceDigestHex(ADMIN_URL) };
    expect(applyOneUrlEnv(env).mode).toBe('pass-through');
    expect(env.PG_DATABASE_URL).toBe(plan.ownerUrl);
    expect(isOneUrlSourceValue(ADMIN_URL)).toBe(true);
    expect(isOneUrlSourceValue(plan.ownerUrl)).toBe(false);
  });

  it.each([
    ['not hex', () => ({ PG_DATABASE_URL: (planOneUrl(base()) as { ownerUrl: string }).ownerUrl, [ONE_URL_SOURCE_DIGEST_ENV]: 'z'.repeat(64) })],
    ['upper-case hex', () => ({ PG_DATABASE_URL: (planOneUrl(base()) as { ownerUrl: string }).ownerUrl, [ONE_URL_SOURCE_DIGEST_ENV]: 'A'.repeat(64) })],
    ['too short', () => ({ PG_DATABASE_URL: (planOneUrl(base()) as { ownerUrl: string }).ownerUrl, [ONE_URL_SOURCE_DIGEST_ENV]: 'a'.repeat(63) })],
    ['empty', () => ({ PG_DATABASE_URL: (planOneUrl(base()) as { ownerUrl: string }).ownerUrl, [ONE_URL_SOURCE_DIGEST_ENV]: '' })],
    ['beside a schema-role URL', () => ({ PG_DATABASE_URL: ADMIN_URL.replace('doadmin:', 'crewflow_app:'), [ONE_URL_SOURCE_DIGEST_ENV]: 'a'.repeat(64) })],
    ['beside no URL', () => ({ [ONE_URL_SOURCE_DIGEST_ENV]: 'a'.repeat(64) })],
    ['beside the admin URL itself (the script never sets that pair)', () => base({ [ONE_URL_SOURCE_DIGEST_ENV]: oneUrlSourceDigestHex(ADMIN_URL) })],
  ])('DENIAL: a carried digest %s is refused, value-free, and records nothing', (_label, make) => {
    const env = { APP_SECRET: SECRET, ...make() } as Record<string, string | undefined>;
    const before = { ...env };
    const error = refusal(() => applyOneUrlEnv(env));
    expect(error.message).toBe(ONE_URL_MESSAGES.sourceDigestMalformed);
    expectValueFree(error.message);
    expect(env).toEqual(before);
    expect(isOneUrlSourceValue(ADMIN_URL)).toBe(false);
  });

  describe('one-url-owner-url.ts (the helper the scripts run in a command substitution)', () => {
    const saved = { ...process.env };
    afterEach(() => {
      for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
      Object.assign(process.env, saved);
      process.exitCode = undefined;
    });
    const runHelper = (): { stdout: string; stderr: string; code: number | string | null | undefined } => {
      const out = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
      const err = jest.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        jest.isolateModules(() => {
          require('../typeorm/scripts/owner-login/one-url-owner-url'); // eslint-disable-line @typescript-eslint/no-require-imports
        });
        return { stdout: out.mock.calls.map((c) => String(c[0])).join(''), stderr: err.mock.calls.map((c) => String(c[0])).join('\n'), code: process.exitCode };
      } finally {
        out.mockRestore();
        err.mockRestore();
      }
    };

    it('prints exactly `<digest>:<crewflow_owner URL>` on stdout and nothing else', () => {
      process.env.PG_DATABASE_URL = ADMIN_URL;
      process.env.APP_SECRET = SECRET;
      delete process.env.PG_ADMIN_URL;
      const r = runHelper();
      expect(r.code).toBe(0);
      expect(r.stderr).toBe('');
      const plan = planOneUrl(base()) as { ownerUrl: string };
      expect(r.stdout).toBe(`${oneUrlSourceDigestHex(ADMIN_URL)}:${plan.ownerUrl}\n`);
      expect(parsePgUrl(r.stdout.slice(65).trim(), 'PG_DATABASE_URL').user).toBe('crewflow_owner');
      expect(process.env.PG_DATABASE_URL).toBe(ADMIN_URL); // it never edits its own environment
    });

    it.each([
      ['a crewflow_owner URL (nothing to swap)', () => (planOneUrl(base()) as { ownerUrl: string }).ownerUrl, SECRET],
      ['the H41 pooler shape', () => ADMIN_URL.replace(':25060/', ':25061/'), SECRET],
      ['an APP_SECRET with a trailing CR', () => ADMIN_URL, `${SECRET}\r`],
    ])('DENIAL: %s -> exit 64, nothing on stdout, one value-free line on stderr', (_label, url, secret) => {
      process.env.PG_DATABASE_URL = url();
      process.env.APP_SECRET = secret;
      delete process.env.PG_ADMIN_URL;
      const r = runHelper();
      expect(r.code).toBe(64);
      expect(r.stdout).toBe('');
      expect(r.stderr).toMatch(/^\[one-url\] REFUSED - /);
      expectValueFree(r.stderr);
    });
  });
});

describe('security review of #493, L2: resolving this process\'s own settings without the swap fails closed', () => {
  const saved = { ...process.env };
  afterEach(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  });
  const productionAdmin = (): void => {
    process.env.NODE_ENV = 'production';
    process.env.RAB_RUNTIME_ENV = 'production';
    delete process.env.DB_TARGET;
    process.env.PG_DATABASE_URL = ADMIN_URL;
    process.env.APP_SECRET = SECRET;
    delete process.env.PG_ADMIN_URL;
  };

  it.each(['migrate', 'cli', 'api', 'worker'] as const)('DENIAL: the %s role with an admin-shaped PG_DATABASE_URL and no swap throws before any connection', (processRole) => {
    productionAdmin();
    let thrown: unknown;
    try {
      resolvePgEnvironment(process.env, { processRole });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(PgConfigError);
    expect((thrown as Error).message).toBe(ONE_URL_MESSAGES.notSwapped);
    expectValueFree((thrown as Error).message);
  });

  it('DENIAL: a plan that cannot be made (a weak APP_SECRET) is a refusal too', () => {
    productionAdmin();
    process.env.APP_SECRET = 'changeme'.repeat(5);
    expect(() => resolvePgEnvironment(process.env, { processRole: 'migrate' })).toThrow(ONE_URL_MESSAGES.appSecretWeak);
  });

  it('after the swap in this process the same call resolves crewflow_owner; a COPY of the environment is never checked', () => {
    productionAdmin();
    const copy = { ...process.env };
    // The copy names the admin URL on purpose (the reviewed admin paths): the factory does not apply this rule to it.
    let copyError: unknown;
    try {
      resolvePgEnvironment(copy, { processRole: 'migrate' });
    } catch (error) {
      copyError = error;
    }
    expect((copyError as Error | undefined)?.message).not.toBe(ONE_URL_MESSAGES.notSwapped);
    applyOneUrlEnv(process.env);
    expect(oneUrlNotSwappedProblem(process.env, true)).toBeNull();
    let resolved: ReturnType<typeof resolvePgEnvironment> | undefined;
    try {
      resolved = resolvePgEnvironment(process.env, { processRole: 'migrate' });
    } catch (error) {
      expect((error as Error).message).not.toBe(ONE_URL_MESSAGES.notSwapped);
    }
    if (resolved) expect(resolved.primary.target.user).toBe('crewflow_owner');
  });

  it('test databases outside production are exempt (fixtures resolve a superuser URL on purpose); production never is', () => {
    expect(oneUrlNotSwappedProblem(base({ NODE_ENV: 'test' }), false)).toBeNull();
    expect(oneUrlNotSwappedProblem(base({ DB_TARGET: 'test' }), false)).toBeNull();
    expect(oneUrlNotSwappedProblem(base({ DB_TARGET: 'test', NODE_ENV: 'production' }), true)).toBe(ONE_URL_MESSAGES.notSwapped);
    expect(oneUrlNotSwappedProblem(base({ NODE_ENV: 'development' }), false)).toBe(ONE_URL_MESSAGES.notSwapped);
    expect(oneUrlNotSwappedProblem(base({ PG_DATABASE_URL: ADMIN_URL.replace('doadmin:', 'crewflow_owner:') }), true)).toBeNull();
  });
});
