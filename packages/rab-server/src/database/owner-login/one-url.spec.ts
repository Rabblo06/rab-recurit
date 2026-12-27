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
  OneUrlConfigError,
  planOneUrl,
  resetOneUrlStateForTests,
} from './one-url';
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

  it('swaps process.env before anything else reads it, printing one value-free line', () => {
    process.env.PG_DATABASE_URL = ADMIN_URL;
    process.env.APP_SECRET = SECRET;
    delete process.env.PG_ADMIN_URL;
    const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      jest.isolateModules(() => {
        require('./one-url-env'); // eslint-disable-line @typescript-eslint/no-require-imports
      });
      expect(parsePgUrl(process.env.PG_DATABASE_URL as string, 'PG_DATABASE_URL').user).toBe('crewflow_owner');
      const printed = log.mock.calls.map((c) => String(c[0])).join('\n');
      expect(printed).toContain('one-URL mode');
      expectValueFree(printed);
    } finally {
      log.mockRestore();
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
