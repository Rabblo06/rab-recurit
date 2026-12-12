import { SeedAiDemoCommand } from './seed-ai-demo.command';
import { SeedQaCommand, seedQaProductionRefusal } from './seed-qa.command';

/**
 * Owner decision 2026-12-12: the seed commands that write an upgrade-logbook row (seed-qa, seed-ai-demo; both on the
 * reviewed import list of upgrade-imports.spec.ts) are refused in production, on ANY production declaration, before they
 * read or write anything.
 */

/** A dependency that fails the test if the command touches it at all. */
function untouchable(name: string): never {
  return new Proxy(
    {},
    {
      get: (_target, key) => {
        if (key === 'then') return undefined;
        throw new Error(`${name}.${String(key)} was used before the production refusal`);
      },
    },
  ) as never;
}

const PRODUCTION_SIGNALS: Array<[string, Record<string, string>]> = [
  ['NODE_ENV=production', { NODE_ENV: 'production' }],
  ['RAB_RUNTIME_ENV=production', { RAB_RUNTIME_ENV: 'production' }],
  ['DB_TARGET=production', { DB_TARGET: 'production' }],
  ['a padded, mixed-case declaration', { RAB_RUNTIME_ENV: ' Production ' }],
];

const ENV_NAMES = ['NODE_ENV', 'RAB_RUNTIME_ENV', 'DB_TARGET', 'SEED_QA_PASSWORD', 'DATABASE_URL', 'PG_DATABASE_URL'] as const;

describe('seed commands are refused in production (owner decision 2026-12-12)', () => {
  const saved: Partial<Record<(typeof ENV_NAMES)[number], string | undefined>> = {};
  beforeEach(() => {
    for (const name of ENV_NAMES) saved[name] = process.env[name];
  });
  afterEach(() => {
    for (const name of ENV_NAMES) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  });

  /** A development process otherwise fit to seed, so only the production signal can cause the refusal. */
  function developmentEnv(): void {
    process.env.NODE_ENV = 'development';
    process.env.RAB_RUNTIME_ENV = 'development';
    process.env.DB_TARGET = 'local';
    process.env.DATABASE_URL = 'postgres://crewflow:pw@127.0.0.1:15432/rab';
    delete process.env.PG_DATABASE_URL;
    process.env.SEED_QA_PASSWORD = 'a-per-run-qa-password-0123';
  }

  describe('seedQaProductionRefusal (pure)', () => {
    it('allows development and test runtimes', () => {
      expect(seedQaProductionRefusal({ NODE_ENV: 'development', RAB_RUNTIME_ENV: 'development', DB_TARGET: 'local' })).toBeNull();
      expect(seedQaProductionRefusal({ NODE_ENV: 'test', DB_TARGET: 'test' })).toBeNull();
    });

    it.each(PRODUCTION_SIGNALS)('refuses %s', (_label, signal) => {
      expect(seedQaProductionRefusal({ NODE_ENV: 'development', ...signal })).toMatch(/^seed-qa refused: this is a production runtime/);
    });
  });

  it.each(PRODUCTION_SIGNALS)('seed-qa run() refuses %s before touching the database', async (_label, signal) => {
    developmentEnv();
    Object.assign(process.env, signal);
    const command = new SeedQaCommand(untouchable('dataSource'), untouchable('tenantContext'), untouchable('passwordHashing'), untouchable('audit'));
    await expect(command.run([], { adminEmail: 'admin@example.test' })).rejects.toThrow(/^seed-qa refused: this is a production runtime/);
  });

  it.each(PRODUCTION_SIGNALS)('seed-ai-demo run() refuses %s before touching the database', async (_label, signal) => {
    developmentEnv();
    Object.assign(process.env, signal);
    const command = new SeedAiDemoCommand(
      untouchable('dataSource'),
      untouchable('tenantContext'),
      untouchable('accountLifecycle'),
      untouchable('audit'),
      untouchable('env'),
    );
    await expect(command.run([], { adminEmail: 'admin@example.test' })).rejects.toThrow(/^seed-ai-demo refused \(nothing was changed\)/);
  });
});
