import * as fs from 'fs';
import * as path from 'path';

import { forbiddenRuntimeEnvNames, NEVER_IN_RUNTIME_ENV, retiredRuntimeEnvNames, retiredRuntimeEnvWarning, runtimeEnvRefusal } from './never-in-runtime-env';
import { resolveRuntimeDatabase, RuntimeDbError } from './runtime-database-guard';

/**
 * Security review L-4: one list (never-in-runtime-env.ts), two enforcers (O1: the Worker bundle launcher is retired). The
 * shell script keeps a literal copy; these tests fail when it drifts, and prove the in-process guard refuses every name.
 */
const DOCKER = path.resolve(__dirname, '../../../../../rab-docker/rab');
const PRESTART = path.join(DOCKER, 'api-prestart.sh');
const LOCAL = 'postgres://crewflow_app:S3cret-PW-do-not-print@127.0.0.1:55462/rab_test';

/** Every name in the `for name in ...; do` refusal loops of api-prestart.sh (continuation lines joined). */
function prestartNames(): string[] {
  const script = fs.readFileSync(PRESTART, 'utf8').replace(/\\\r?\n/g, ' ');
  const names: string[] = [];
  for (const match of script.matchAll(/^\s*for name in ([^;]+); do/gm)) names.push(...match[1]!.trim().split(/\s+/));
  return names;
}

/** Every prefix in the `for prefix in ...; do` loop of api-prestart.sh. */
function prestartPrefixes(): string[] {
  const script = fs.readFileSync(PRESTART, 'utf8');
  return [...script.matchAll(/^\s*for prefix in ([^;]+); do/gm)].flatMap((m) => m[1]!.trim().split(/\s+/));
}

const sorted = (xs: readonly string[]) => [...xs].sort();

describe('never-in-runtime-env (security review L-4): one list, two enforcers', () => {
  it('the list holds every name the review requires, each once', () => {
    const names = NEVER_IN_RUNTIME_ENV.map((e) => e.name);
    expect(new Set(names).size).toBe(names.length);
    for (const required of [
      'DATABASE_URL_UNPOOLED',
      'CREWFLOW_PROVISIONER_DATABASE_URL',
      'CREWFLOW_PRESTART_MIGRATION_DATABASE_URL',
      'CREWFLOW_MIGRATION_DATABASE_URL',
      'CREWFLOW_MIGRATION_APPROVED',
      'CREWFLOW_MIGRATION_PHASE',
      'CREWFLOW_MIGRATOR_PASSWORD',
      'CREWFLOW_BOOTSTRAP_PASSWORD',
      'CREWFLOW_APP_BOOTSTRAP_PASSWORD',
      'ALLOW_PRODUCTION_DB_COMMANDS',
      'DB_TARGET',
      'CREWFLOW_DEPLOYMENT_IDENTITY_BOOTSTRAP',
      'PG_ADMIN_URL',
      'PG_ADMIN_DIRECT_URL',
      'CREWFLOW_OPS_RUN',
      'PG_OPS_APP_DATABASE_URL',
      'CREWFLOW_OPS_ACTOR_SOURCE',
      'CREWFLOW_OPS_ACTOR_ID',
      'CREWFLOW_OPS_CHANGE_REF',
    ]) {
      expect(names).toContain(required);
    }
  });

  it('Part C4: the retired HWS_RUNTIME_ENABLED switch refuses to start the API, the Worker and the provisioner, whatever its value ("true" included), naming the variable; api-prestart.sh refuses it too', () => {
    for (const processName of ['api', 'worker', 'provisioner'] as const) {
      expect(forbiddenRuntimeEnvNames(processName)).toContain('HWS_RUNTIME_ENABLED');
      for (const value of ['true', 'false', 'TRUE', '1', 'yes']) {
        for (const env of [{ HWS_RUNTIME_ENABLED: value }, { NODE_ENV: 'production', RAB_RUNTIME_ENV: 'production', HWS_RUNTIME_ENABLED: value }]) {
          const refusal = runtimeEnvRefusal(env, processName);
          expect(refusal?.name).toBe('HWS_RUNTIME_ENABLED');
          expect(refusal?.why).toMatch(/retired HWS runtime switch.*not even "true".*Remove it/);
        }
      }
      // The same rule as every entry of the list: a blank value counts as absent.
      expect(runtimeEnvRefusal({ HWS_RUNTIME_ENABLED: '' }, processName)).toBeNull();
      expect(runtimeEnvRefusal({}, processName)).toBeNull();
    }
    // The in-process guard's own message names the variable and the process.
    expect(() => resolveRuntimeDatabase({ processName: 'worker', env: { NODE_ENV: 'test', PG_DATABASE_URL: LOCAL, HWS_RUNTIME_ENABLED: 'true' }, dotenvValues: {} })).toThrow(
      /HWS_RUNTIME_ENABLED is present in the worker process's environment\. It is the retired HWS runtime switch.*Refusing to start\./,
    );
    expect(prestartNames()).toContain('HWS_RUNTIME_ENABLED');
  });

  it('one-URL plan §3.4: the retired WORKSPACE_PROVISIONER_INTERVAL_SECONDS no longer refuses a start; it is ignored and named in ONE warning (never its value); api-prestart.sh no longer refuses it', () => {
    for (const processName of ['api', 'worker', 'provisioner'] as const) {
      expect(forbiddenRuntimeEnvNames(processName)).not.toContain('WORKSPACE_PROVISIONER_INTERVAL_SECONDS');
      for (const value of ['300', '5', '3600', 'S3cret']) {
        for (const env of [{ WORKSPACE_PROVISIONER_INTERVAL_SECONDS: value }, { NODE_ENV: 'production', RAB_RUNTIME_ENV: 'production', WORKSPACE_PROVISIONER_INTERVAL_SECONDS: value }]) {
          expect(runtimeEnvRefusal(env, processName)).toBeNull();
          const warning = retiredRuntimeEnvWarning(env, processName);
          expect(warning).toContain('WORKSPACE_PROVISIONER_INTERVAL_SECONDS');
          expect(warning).not.toContain(value);
        }
      }
      expect(retiredRuntimeEnvWarning({ WORKSPACE_PROVISIONER_INTERVAL_SECONDS: ' ' }, processName)).toBeNull();
    }
    expect(
      resolveRuntimeDatabase({ processName: 'worker', env: { NODE_ENV: 'test', PG_DATABASE_URL: LOCAL, WORKSPACE_PROVISIONER_INTERVAL_SECONDS: 'S3cret' }, dotenvValues: {} }).classification,
    ).toBe('LOCAL');
    expect(prestartNames()).not.toContain('WORKSPACE_PROVISIONER_INTERVAL_SECONDS');
  });

  it('first platform admin at boot (2026-11-19): BOOTSTRAP_ADMIN_PASSWORD is refused in every runtime process by both enforcers; the five inputs rab-api reads are not', () => {
    for (const processName of ['api', 'worker', 'provisioner'] as const) {
      expect(forbiddenRuntimeEnvNames(processName)).toContain('BOOTSTRAP_ADMIN_PASSWORD');
      const refusal = runtimeEnvRefusal({ NODE_ENV: 'production', RAB_RUNTIME_ENV: 'production', BOOTSTRAP_ADMIN_PASSWORD: 'S3cret-PW-do-not-print' }, processName);
      expect(refusal?.name).toBe('BOOTSTRAP_ADMIN_PASSWORD');
      expect(refusal?.why).not.toContain('S3cret-PW-do-not-print');
      expect(runtimeEnvRefusal({ BOOTSTRAP_ADMIN_PASSWORD: ' ' }, processName)).toBeNull();
    }
    expect(prestartNames()).toContain('BOOTSTRAP_ADMIN_PASSWORD');
    for (const name of ['BOOTSTRAP_ADMIN_EMAIL', 'BOOTSTRAP_ADMIN_FIRST_NAME', 'BOOTSTRAP_ADMIN_LAST_NAME', 'BOOTSTRAP_ADMIN_ORG_SLUG', 'BOOTSTRAP_ADMIN_ORG_NAME']) {
      expect(forbiddenRuntimeEnvNames('api')).not.toContain(name);
      expect(prestartNames()).not.toContain(name);
      expect(runtimeEnvRefusal({ NODE_ENV: 'production', RAB_RUNTIME_ENV: 'production', [name]: 'admin@example.test' }, 'api')).toBeNull();
    }
    // The command authority stays refused on the API start.
    for (const name of ['DB_TARGET', 'ALLOW_PRODUCTION_DB_COMMANDS']) {
      expect(runtimeEnvRefusal({ NODE_ENV: 'production', [name]: 'production' }, 'api')?.name).toBe(name);
      expect(prestartNames()).toContain(name);
    }
  });

  it('api-prestart.sh refuses exactly the API list (parity with the shared constant)', () => {
    const names = prestartNames();
    expect(new Set(names).size).toBe(names.length);
    expect(sorted(names)).toEqual(sorted(forbiddenRuntimeEnvNames('api')));
  });

  it('O1: the Worker bundle launcher is gone, so nothing may hold the provisioner credential any more (API and Worker refuse it by name)', () => {
    expect(fs.existsSync(path.join(DOCKER, 'worker-bundle/start-worker-bundle.cjs'))).toBe(false);
    for (const processName of ['api', 'worker'] as const) {
      expect(forbiddenRuntimeEnvNames(processName)).toContain('CREWFLOW_PROVISIONER_DATABASE_URL');
    }
    expect(prestartNames()).toContain('CREWFLOW_PROVISIONER_DATABASE_URL');
  });

  it.each(['api', 'worker', 'provisioner'] as const)('the in-process runtime guard refuses every listed name in the %s process (DB_TARGET: any value but a tolerated non-production local|test)', (processName) => {
    const forbidden = forbiddenRuntimeEnvNames(processName);
    for (const name of forbidden) {
      let message = '';
      try {
        resolveRuntimeDatabase({ processName, env: { NODE_ENV: 'development', PG_DATABASE_URL: LOCAL, [name]: 'S3cret-PW-do-not-print' }, dotenvValues: {} });
      } catch (error) {
        expect(error).toBeInstanceOf(RuntimeDbError);
        message = (error as Error).message;
      }
      expect(message).toMatch(new RegExp(`^${name} is present in the ${processName} process's environment\\. .*Refusing to start\\.$`));
      expect(message).not.toContain('S3cret-PW-do-not-print');
      // A blank value counts as absent.
      expect(resolveRuntimeDatabase({ processName, env: { NODE_ENV: 'development', PG_DATABASE_URL: LOCAL, [name]: ' ' }, dotenvValues: {} }).classification).toBe('LOCAL');
    }
    // Only the provisioner may hold the deprecated elevated name (non-production).
    expect(forbidden.includes('DATABASE_URL_UNPOOLED')).toBe(processName !== 'provisioner');
  });

  it('L-4 follow-up: the ONLY value-aware entry is DB_TARGET (local|test, outside production); ALLOW_PRODUCTION_DB_COMMANDS stays by name', () => {
    const valueAware = NEVER_IN_RUNTIME_ENV.filter((e) => e.toleratedOutsideProduction !== undefined);
    expect(valueAware.map((e) => [e.name, e.toleratedOutsideProduction])).toEqual([['DB_TARGET', ['local', 'test']]]);
    for (const processName of ['api', 'worker', 'provisioner'] as const) {
      expect(runtimeEnvRefusal({ NODE_ENV: 'development', DB_TARGET: 'local' }, processName)).toBeNull();
      expect(runtimeEnvRefusal({ DB_TARGET: 'test' }, processName)).toBeNull();
      expect(runtimeEnvRefusal({ NODE_ENV: 'development', DB_TARGET: 'production' }, processName)?.name).toBe('DB_TARGET');
      expect(runtimeEnvRefusal({ NODE_ENV: 'development', DB_TARGET: 'staging' }, processName)?.name).toBe('DB_TARGET');
      expect(runtimeEnvRefusal({ NODE_ENV: 'production', DB_TARGET: 'local' }, processName)?.name).toBe('DB_TARGET');
      expect(runtimeEnvRefusal({ RAB_RUNTIME_ENV: ' PRODUCTION ', DB_TARGET: 'test' }, processName)?.name).toBe('DB_TARGET');
      expect(runtimeEnvRefusal({ NODE_ENV: 'development', ALLOW_PRODUCTION_DB_COMMANDS: 'false' }, processName)?.name).toBe('ALLOW_PRODUCTION_DB_COMMANDS');
      expect(runtimeEnvRefusal({ NODE_ENV: 'development', DB_TARGET: ' ' }, processName)).toBeNull();
    }
  });

  it('owner-login architecture: one PG_DATABASE_URL — legacy / second URLs, role passwords and the removed mode switch are refused in the API and Worker', () => {
    const OWNER_LOGIN_NAMES = [
      'DATABASE_URL',
      'DATABASE_DIRECT_URL',
      'PG_DATABASE_REPLICA_URL',
      'PG_WORKER_DATABASE_URL',
      'CREWFLOW_WORKER_BOOTSTRAP_PASSWORD',
      'CREWFLOW_OWNER_PASSWORD',
      'CREWFLOW_OWNER_BOOTSTRAP_PASSWORD',
    ];
    for (const processName of ['api', 'worker'] as const) {
      for (const name of [...OWNER_LOGIN_NAMES, 'DATABASE_URL_UNPOOLED', 'CREWFLOW_PROVISIONER_DATABASE_URL', 'CREWFLOW_MIGRATION_DATABASE_URL', 'PG_OPS_APP_DATABASE_URL', 'CREWFLOW_BOOTSTRAP_PASSWORD', 'CREWFLOW_APP_BOOTSTRAP_PASSWORD', 'CREWFLOW_MIGRATOR_PASSWORD', 'ALLOW_PRODUCTION_DB_COMMANDS']) {
        expect(forbiddenRuntimeEnvNames(processName)).toContain(name);
        expect(runtimeEnvRefusal({ NODE_ENV: 'development', [name]: 'x' }, processName)?.name).toBe(name);
      }
    }
    // The provisioner process role (the separate process was removed in X5.1; the role stays until X3.5-S8) is left exactly as it was.
    for (const name of OWNER_LOGIN_NAMES) expect(forbiddenRuntimeEnvNames('provisioner')).not.toContain(name);
    // Actionable messages: the legacy name says what to rename it to.
    expect(runtimeEnvRefusal({ DATABASE_URL: 'x' }, 'api')?.why).toMatch(/Rename it to PG_DATABASE_URL/);
  });

  it('DB-SETUP (plan §2.2): PG_DATABASE_PASSWORD (the bundled db admin password) is refused in the API and the Worker, by both enforcers, value never echoed', () => {
    for (const processName of ['api', 'worker'] as const) {
      expect(forbiddenRuntimeEnvNames(processName)).toContain('PG_DATABASE_PASSWORD');
      const refusal = runtimeEnvRefusal({ NODE_ENV: 'development', PG_DATABASE_PASSWORD: 'S3cret-PW-do-not-print' }, processName);
      expect(refusal?.name).toBe('PG_DATABASE_PASSWORD');
      expect(refusal?.why).toMatch(/only docker compose reads it/);
      expect(refusal?.why).not.toContain('S3cret-PW-do-not-print');
      // Production too, and a blank value (a compose `KEY=` line) counts as absent.
      expect(runtimeEnvRefusal({ NODE_ENV: 'production', RAB_RUNTIME_ENV: 'production', PG_DATABASE_PASSWORD: 'x' }, processName)?.name).toBe('PG_DATABASE_PASSWORD');
      expect(runtimeEnvRefusal({ PG_DATABASE_PASSWORD: ' ' }, processName)).toBeNull();
    }
    // The image enforcer (api-prestart.sh) names it too (the parity test above checks the whole list).
    expect(prestartNames()).toContain('PG_DATABASE_PASSWORD');
    // The superseded provisioner process is left exactly as it was.
    expect(forbiddenRuntimeEnvNames('provisioner')).not.toContain('PG_DATABASE_PASSWORD');
  });

  it('DENIAL PG_ADMIN_URL (owner decision 2026-11-17): the database admin URL is refused in every runtime process, by both enforcers, value never echoed', () => {
    const adminUrl = 'postgres://doadmin:S3cret-ADMIN-do-not-print@db.example:5432/crewflow?sslmode=verify-full';
    for (const processName of ['api', 'worker', 'provisioner'] as const) {
      expect(forbiddenRuntimeEnvNames(processName)).toContain('PG_ADMIN_URL');
      for (const env of [{ NODE_ENV: 'development' }, { NODE_ENV: 'production', RAB_RUNTIME_ENV: 'production' }]) {
        const refusal = runtimeEnvRefusal({ ...env, PG_ADMIN_URL: adminUrl }, processName);
        expect(refusal?.name).toBe('PG_ADMIN_URL');
        expect(refusal?.why).toMatch(/only the one-shot db-setup service reads it/);
        expect(refusal?.why).not.toContain('S3cret-ADMIN-do-not-print');
      }
      expect(runtimeEnvRefusal({ PG_ADMIN_URL: ' ' }, processName)).toBeNull();
    }
    expect(prestartNames()).toContain('PG_ADMIN_URL');
  });

  it('DENIAL L-1 (review of PR #230): the admin URL under its other names (PG_DATABASE_ADMIN_URL, CREWFLOW_BUNDLED_DB_ADMIN_URL) is refused in every runtime process, by every enforcer', () => {
    const url = 'postgresql://postgres:S3cret-ADMIN-do-not-print@db:5432/crewflow?sslmode=verify-full';
    const workerSource = fs.readFileSync(path.join(DOCKER, 'worker-start.sh'), 'utf8');
    const workerLoop = /^for name in ([^;]+); do/m.exec(workerSource)?.[1]?.trim().split(/\s+/) ?? [];
    // Security review F2 of PR #259: PG_ADMIN_DIRECT_URL (the direct address of the admin login) under the same rule.
    for (const name of ['PG_ADMIN_URL', 'PG_ADMIN_DIRECT_URL', 'PG_DATABASE_ADMIN_URL', 'CREWFLOW_BUNDLED_DB_ADMIN_URL']) {
      for (const processName of ['api', 'worker', 'provisioner'] as const) {
        expect(forbiddenRuntimeEnvNames(processName)).toContain(name);
        const refusal = runtimeEnvRefusal({ NODE_ENV: 'production', RAB_RUNTIME_ENV: 'production', [name]: url }, processName);
        expect(refusal?.name).toBe(name);
        expect(refusal?.why).not.toContain('S3cret-ADMIN-do-not-print');
        // The compose files pin PG_ADMIN_URL to "" on rab-api / rab-worker (owner decision L-2): empty counts as absent.
        expect(runtimeEnvRefusal({ [name]: '' }, processName)).toBeNull();
      }
      expect(prestartNames()).toContain(name);
      expect(workerLoop).toContain(name);
    }
    // ... and both entrypoints refuse ANY variable holding a postgres:// URL (their own PG_DATABASE_URL has its own refusal).
    for (const file of ['api-prestart.sh', 'worker-start.sh']) {
      const source = fs.readFileSync(path.join(DOCKER, file), 'utf8');
      expect(source).toContain('for forbidden in $(crewflow_db_url_names); do');
      expect(source).toContain('# BEGIN crewflow database-URL refusal');
    }
  });

  it('one-URL plan §3.4: CREWFLOW_PROVISIONER_* switches are ignored with ONE sorted warning line (names only), never a refusal; api-prestart.sh has no prefix loop any more', () => {
    expect(prestartPrefixes()).toEqual([]);
    for (const processName of ['api', 'worker'] as const) {
      const env = { NODE_ENV: 'production', RAB_RUNTIME_ENV: 'production', CREWFLOW_PROVISIONER_ENABLED: 'true', CREWFLOW_PROVISIONER_A: 'S3cret-value', WORKER_PROVISIONER_CONNECTIONS: '2' };
      expect(runtimeEnvRefusal(env, processName)).toBeNull();
      const warning = retiredRuntimeEnvWarning(env, processName)!;
      expect(warning).toContain(`the ${processName} process ignores CREWFLOW_PROVISIONER_A, CREWFLOW_PROVISIONER_ENABLED, WORKER_PROVISIONER_CONNECTIONS:`);
      expect(warning).not.toContain('S3cret-value');
      expect(warning).not.toContain('true');
      expect(retiredRuntimeEnvWarning({ CREWFLOW_PROVISIONER_ENABLED: ' ' }, processName)).toBeNull();
      expect(retiredRuntimeEnvWarning({}, processName)).toBeNull();
    }
    expect(retiredRuntimeEnvNames({ CREWFLOW_PROVISIONER_ENABLED: 'false', OTHER: 'x' })).toEqual(['CREWFLOW_PROVISIONER_ENABLED']);
  });

  it('DENIAL (H43 pending, lead decision 2026-12-25): the provisioner CREDENTIAL is still refused, never downgraded to a warning, and never named in the warning', () => {
    const url = 'postgres://crewflow:S3cret-PW-do-not-print@db:5432/crewflow';
    for (const processName of ['api', 'worker'] as const) {
      const env = { NODE_ENV: 'production', RAB_RUNTIME_ENV: 'production', CREWFLOW_PROVISIONER_DATABASE_URL: url, CREWFLOW_PROVISIONER_ENABLED: 'true' };
      const refusal = runtimeEnvRefusal(env, processName);
      expect(refusal?.name).toBe('CREWFLOW_PROVISIONER_DATABASE_URL');
      expect(refusal?.why).not.toContain('S3cret-PW-do-not-print');
      expect(retiredRuntimeEnvNames(env)).toEqual(['CREWFLOW_PROVISIONER_ENABLED']);
      expect(() => resolveRuntimeDatabase({ processName, env: { NODE_ENV: 'development', PG_DATABASE_URL: LOCAL, CREWFLOW_PROVISIONER_DATABASE_URL: url }, dotenvValues: {} })).toThrow(
        /^CREWFLOW_PROVISIONER_DATABASE_URL is present in the .* process's environment\. .*Refusing to start\.$/,
      );
    }
    expect(prestartNames()).toContain('CREWFLOW_PROVISIONER_DATABASE_URL');
  });

  it('DENIAL (security review of PR #484, LOW): a retired CREWFLOW_PROVISIONER_* name shaped like a credential is refused in the API and the Worker, by both enforcers, value never echoed and never in the warning', () => {
    const secret = 'S3cret-do-not-print';
    const names = ['CREWFLOW_PROVISIONER_PASSWORD', 'CREWFLOW_PROVISIONER_DIRECT_URL', 'CREWFLOW_PROVISIONER_api_token', 'CREWFLOW_PROVISIONER_SECRET_KEY', 'CREWFLOW_PROVISIONER_DSN'];
    for (const processName of ['api', 'worker'] as const) {
      for (const name of names) {
        const env = { NODE_ENV: 'production', RAB_RUNTIME_ENV: 'production', CREWFLOW_PROVISIONER_ENABLED: 'true', [name]: secret };
        const refusal = runtimeEnvRefusal(env, processName);
        expect(refusal?.name).toBe(name);
        expect(refusal?.why).not.toContain(secret);
        expect(retiredRuntimeEnvNames(env)).toEqual(['CREWFLOW_PROVISIONER_ENABLED']);
        expect(retiredRuntimeEnvWarning(env, processName)).not.toContain(name);
        let message = '';
        try {
          resolveRuntimeDatabase({ processName, env: { NODE_ENV: 'development', PG_DATABASE_URL: LOCAL, [name]: secret }, dotenvValues: {} });
        } catch (error) {
          expect(error).toBeInstanceOf(RuntimeDbError);
          message = (error as Error).message;
        }
        expect(message).toMatch(new RegExp(`^${name} is present in the ${processName} process's environment\\. .*Refusing to start\\.$`));
        expect(message).not.toContain(secret);
      }
      // A blank value counts as absent; a plain switch is never mistaken for a credential.
      expect(runtimeEnvRefusal({ CREWFLOW_PROVISIONER_PASSWORD: '  ' }, processName)).toBeNull();
      expect(runtimeEnvRefusal({ CREWFLOW_PROVISIONER_ENABLED: 'true', CREWFLOW_PROVISIONER_INTERVAL: '60' }, processName)).toBeNull();
    }
    // The image enforcer carries the same name pattern (its `case`, below the refusal loops).
    const script = fs.readFileSync(PRESTART, 'utf8');
    expect(script).toContain("for retired in $(env | sed -n 's/^\\(CREWFLOW_PROVISIONER_[A-Za-z0-9_]*\\)=.*/\\1/p' | sort -u); do");
    expect(script).toContain('*PASS*|*SECRET*|*TOKEN*|*KEY*|*URL*|*URI*|*DSN*|*CRED*|*CERT*)');
  });

  it('L-4 follow-up: the image enforcer stays strict BY NAME (DB_TARGET included); it never sees a developer .env', () => {
    expect(prestartNames()).toContain('DB_TARGET');
    // The dev compose blanks DB_TARGET on both image services, so the strict rule never refuses a legitimate start there.
    const compose = fs.readFileSync(path.join(DOCKER, '..', 'docker-compose.yml'), 'utf8');
    expect(compose.match(/^\s+DB_TARGET: ''$/gm)?.length).toBeGreaterThanOrEqual(2);
  });
});
