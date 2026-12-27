/**
 * One-URL plan §2.2 (Stream 2 PR 3): the migrate child's bootstrap and harden steps. Every failure is fail closed with a
 * code api-prestart.sh never serves on (64, 67, 68; never 70), and only the role steps ever see the admin URL.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

import type { OwnerBootstrapResult } from '../../owner-login/owner-bootstrap';
import { STARTUP_EXIT_CODES } from '../../../../owner-login/runtime-db-config';
import { ONE_URL_HARDEN_TIMEOUT_SECONDS, ONE_URL_START_MESSAGES, runOneUrlBootstrap, runOneUrlDoctor, runOneUrlHarden } from './one-url-start';

const ADMIN = 'postgresql://doadmin:ADMINSENTINEL1@db-direct.example:25060/crewflow?sslmode=verify-full';
const OWNER = 'postgresql://crewflow_owner:derived0123456789abcdefghijklmnopqrstu@db-direct.example:25060/crewflow?sslmode=verify-full';
const ENV = { PG_DATABASE_URL: OWNER, APP_SECRET: 'x'.repeat(40) };
const result = (over: Partial<OwnerBootstrapResult>): OwnerBootstrapResult => ({
  outcome: 'unchanged',
  exitCode: 0,
  created: false,
  passwordSet: false,
  grantAdded: false,
  createRole: 'none',
  code: null,
  ...over,
});

describe('runOneUrlBootstrap', () => {
  it('runs the bootstrap with the admin URL as PG_ADMIN_URL, the crewflow_owner URL as PG_DATABASE_URL, and no manual steps', async () => {
    const lines: string[] = [];
    const bootstrap = jest.fn(async () => result({ outcome: 'created', created: true, passwordSet: true, createRole: 'marked' }));
    const r = await runOneUrlBootstrap(ENV, ADMIN, { bootstrap, log: (l) => lines.push(l) });
    expect(r.ok).toBe(true);
    const [env, options] = bootstrap.mock.calls[0] as unknown as [Record<string, string>, { manualSteps: boolean; resetPasswordOnMismatch: boolean }];
    expect(env.PG_ADMIN_URL).toBe(ADMIN);
    expect(env.PG_DATABASE_URL).toBe(OWNER);
    expect(options.manualSteps).toBe(false);
    // H42: one-URL mode asks the bootstrap to reset a crewflow_owner password that is not the derived one.
    expect(options.resetPasswordOnMismatch).toBe(true);
    expect(ENV).not.toHaveProperty('PG_ADMIN_URL'); // the caller's environment is never changed
    expect(lines.join('\n')).not.toContain('ADMINSENTINEL');
  });

  it('DENIAL: a refusal is exit 64; a 28P01 the bootstrap could not repair (e.g. the admin login) names both cases (H42)', async () => {
    const lines: string[] = [];
    const r = await runOneUrlBootstrap(ENV, ADMIN, { bootstrap: async () => result({ outcome: 'refused', exitCode: 64, code: '28P01' }), log: (l) => lines.push(l) });
    expect(r).toEqual({ ok: false, exitCode: STARTUP_EXIT_CODES.config, reason: 'one-URL bootstrap refused' });
    expect(lines).toContain(ONE_URL_START_MESSAGES.passwordMismatchH42);
    expect(ONE_URL_START_MESSAGES.passwordMismatchH42).toContain('H42');
    expect(ONE_URL_START_MESSAGES.passwordMismatchH42).not.toContain('TODO-OWNER');
    expect(lines.join('\n')).not.toContain('ADMINSENTINEL');
  });

  it('DENIAL: an unexpected bootstrap failure is exit 67, never 70 (the one nonzero code the API serves on)', async () => {
    const r = await runOneUrlBootstrap(ENV, ADMIN, { bootstrap: async () => result({ outcome: 'failed', exitCode: 70, code: 'XX000' }), log: () => undefined });
    expect(r).toEqual({ ok: false, exitCode: STARTUP_EXIT_CODES.identity, reason: 'one-URL bootstrap failed' });
    expect(STARTUP_EXIT_CODES.identity).not.toBe(STARTUP_EXIT_CODES.degradedContinue);
  });
});

describe('runOneUrlHarden', () => {
  it('runs harden with the admin URL and a short safety bound, and accepts only a CREATEROLE-free end state', async () => {
    for (const createRole of ['removed', 'mark-cleared', 'none'] as const) {
      const harden = jest.fn(async () => result({ createRole }));
      const r = await runOneUrlHarden(ENV, ADMIN, { harden, log: () => undefined });
      expect(r.ok).toBe(true);
      const [env] = harden.mock.calls[0] as unknown as [Record<string, string>];
      expect(env.PG_ADMIN_URL).toBe(ADMIN);
      expect(env.CREWFLOW_DB_HARDEN_TIMEOUT_SECONDS).toBe(ONE_URL_HARDEN_TIMEOUT_SECONDS);
    }
  });

  it('DENIAL: CREATEROLE still held (marked / kept), harden not run, a refusal or a failure -> exit 68, never served', async () => {
    for (const r0 of [result({ createRole: 'marked' }), result({ createRole: 'kept' }), result({ createRole: 'not-run' }), result({ exitCode: 64, outcome: 'refused' }), result({ exitCode: 70, outcome: 'failed', code: 'TIMEOUT' })]) {
      const r = await runOneUrlHarden(ENV, ADMIN, { harden: async () => r0, log: () => undefined });
      expect(r).toEqual({ ok: false, exitCode: STARTUP_EXIT_CODES.postCheck, reason: 'one-URL harden failed: crewflow_owner may still hold CREATEROLE' });
    }
  });
});

describe('runOneUrlDoctor (plan §2.7)', () => {
  it('runs db:doctor for the API with the crewflow_owner environment only (never the admin URL); healthy -> ok', async () => {
    const seen: Array<Record<string, unknown>> = [];
    const step = await runOneUrlDoctor(ENV, {
      doctor: async (options) => {
        seen.push(options as unknown as Record<string, unknown>);
        return { ok: true, checks: [] };
      },
      log: () => undefined,
    });
    expect(step.ok).toBe(true);
    expect(seen).toHaveLength(1);
    expect(seen[0].processName).toBe('api');
    expect(JSON.stringify((seen[0] as { env: unknown }).env)).not.toContain('ADMINSENTINEL1');
  });

  it('DENIAL: a FAIL, or the doctor itself throwing, is exit 68 (never 70, never served)', async () => {
    const lines: string[] = [];
    const failed = await runOneUrlDoctor(ENV, { doctor: async () => ({ ok: false, checks: [] }), log: (l) => lines.push(l) });
    expect(failed).toEqual({ ok: false, exitCode: STARTUP_EXIT_CODES.postCheck, reason: 'one-URL db:doctor failed' });
    expect(lines).toContain(ONE_URL_START_MESSAGES.doctorFailed);
    const threw = await runOneUrlDoctor(ENV, { doctor: async () => Promise.reject(new TypeError('postgresql://doadmin:ADMINSENTINEL1@h/db')), log: (l) => lines.push(l) });
    expect(threw).toMatchObject({ ok: false, exitCode: 68 });
    expect(lines.join('\n')).not.toContain('ADMINSENTINEL1');
  });
});

describe('twenty-migrate.ts wiring (static)', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'twenty', 'twenty-migrate.ts'), 'utf8');
  it('swaps the URL first, then bootstrap, then the migrations, then harden, in that order', () => {
    const at = (needle: string) => source.indexOf(needle);
    expect(at('applyOneUrlEnv(process.env, { keepAdminUrl: true })')).toBeGreaterThan(0);
    expect(at('applyOneUrlEnv(process.env, { keepAdminUrl: true })')).toBeLessThan(at('readRuntimeDbConfig(process.env)'));
    expect(at('readRuntimeDbConfig(process.env)')).toBeLessThan(at('runOneUrlBootstrap('));
    expect(at('runOneUrlBootstrap(')).toBeLessThan(at('runMigrateOnStart('));
    expect(at('runMigrateOnStart(')).toBeLessThan(at('runOneUrlHarden('));
    // Plan §2.7: db:doctor after harden, with the admin URL already dropped.
    expect(at('runOneUrlHarden(')).toBeLessThan(at('runOneUrlDoctor('));
    expect(source.lastIndexOf('adminUrl = undefined', at('runOneUrlDoctor('))).toBeGreaterThan(at('runOneUrlHarden('));
    expect(at('if (!doctor.ok)')).toBeGreaterThan(at('runOneUrlDoctor('));
    expect(at('return doctor.exitCode;')).toBeGreaterThan(at('if (!doctor.ok)'));
  });
});
