import 'reflect-metadata';
import { Client } from 'pg';

import {
  ROLE_KEY_NO_COMMA_DEFINITION,
  ROLE_KEY_NO_COMMA_STATE_SQL,
  RoleKeyNoComma1786721598000,
} from '../../database/typeorm/core/migrations/1786721598000-RoleKeyNoComma';
import { integrationTestDatabase, integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';
import { SeededWorkspace, seedWorkspace } from './helpers/workspace-fixtures';

/**
 * Owner-requested hardening before #243 (NEW SQL, throwaway databases only): RoleKeyNoComma1786721598000. `rab.role` is the
 * caller's role keys joined with ',', and #243's policy splits it on ','. Proves:
 *  - core.role carries `role_key_no_comma`, validated, with the exact definition;
 *  - a key containing a comma is refused (23514) for every writer: the superuser, and the runtime login inside its own
 *    tenant (where RLS would admit the row) — the abuse case `custom_x,staff`, which would otherwise split into `staff`;
 *  - keys without a comma still insert;
 *  - the preflight: up() on a database that already holds a comma key refuses with a named message, even though FORCE RLS
 *    would hide every row from a count (nothing changed); up() is a no-op on a re-run;
 *  - down() refuses while the widened policy migration (StaffShiftTeamMultiRole1786721600000) is applied.
 */
jest.setTimeout(300_000);

const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;
const SFX = Math.random().toString(36).replace(/[^a-z]/g, '').slice(0, 6) || 'x';

describeIfDb('role.key can never contain a comma (integration, throwaway database)', () => {
  const { adminUrl, appUrl } = RUN ? integrationTestDatabase() : ({} as never);
  let admin: Client;
  let app: Client;
  let w: SeededWorkspace;
  const runnerOf = (c: Client) => ({ isTransactionActive: true, query: async (sql: string, params?: unknown[]) => (await c.query(sql, params as unknown[])).rows }) as never;
  const code = (p: Promise<unknown>) => p.then(() => 'ok', (e: { code?: string; constraint?: string }) => `${e.code ?? 'error'}:${e.constraint ?? ''}`);
  const state = async () => (await admin.query(ROLE_KEY_NO_COMMA_STATE_SQL)).rows as Array<{ validated: boolean; def: string }>;

  /** Runs fn inside a transaction on `c` that is always rolled back. */
  const rolledBack = async <T>(c: Client, fn: () => Promise<T>): Promise<T> => {
    await c.query('BEGIN');
    try {
      return await fn();
    } finally {
      await c.query('ROLLBACK');
    }
  };

  beforeAll(async () => {
    admin = new Client({ connectionString: adminUrl });
    app = new Client({ connectionString: appUrl });
    await admin.connect();
    await app.connect();
    w = await seedWorkspace(admin, `rolecomma-${SFX}`);
  });

  afterAll(async () => {
    await app?.end();
    await admin?.end();
  });

  it('core.role carries role_key_no_comma, validated, with the exact definition', async () => {
    expect(await state()).toEqual([{ validated: true, def: ROLE_KEY_NO_COMMA_DEFINITION }]);
  });

  it.each([
    ['an organisation role key with a comma', null, 'staff,manager'],
    ['a member role key that would split into staff', 'ws', 'custom_x,staff'],
    ['a key that is only a comma', null, ','],
  ])('%s is refused for the superuser (23514 role_key_no_comma)', async (_label, ws, key) => {
    const result = await rolledBack(admin, () =>
      code(admin.query(`INSERT INTO core.role (organisation_id, workspace_id, key, name) VALUES ($1, $2, $3, 'Comma')`, [w.org, ws ? w.id : null, key])),
    );
    expect(result).toBe('23514:role_key_no_comma');
  });

  it('the runtime login, inside its own tenant (RLS admits the row), is refused the custom_x,staff key', async () => {
    const result = await rolledBack(app, async () => {
      await app.query(`SELECT set_config('rab.organisation_id', $1, true), set_config('rab.workspace_id', $2, true), set_config('rab.user_id', $3, true)`, [
        w.org,
        w.id,
        w.owner,
      ]);
      return code(app.query(`INSERT INTO core.role (organisation_id, workspace_id, key, name) VALUES ($1, $2, 'custom_x,staff', 'Comma')`, [w.org, w.id]));
    });
    expect(result).toBe('23514:role_key_no_comma');
  });

  it('keys without a comma still insert', async () => {
    const result = await rolledBack(admin, () =>
      code(admin.query(`INSERT INTO core.role (organisation_id, workspace_id, key, name) VALUES ($1, $2, 'custom_night_staff', 'Night staff')`, [w.org, w.id])),
    );
    expect(result).toBe('ok'); // code() reports a success as 'ok' (no constraint)
  });

  it('preflight: up() refuses a database that already holds a comma key (rolled back, nothing changed)', async () => {
    await rolledBack(admin, async () => {
      // The state before the migration: no constraint, and a violating row in some organisation.
      await admin.query(`ALTER TABLE core.role DROP CONSTRAINT role_key_no_comma`);
      await admin.query(`INSERT INTO core.role (organisation_id, key, name) VALUES ($1, 'staff,manager', 'Comma')`, [w.org]);
      await expect(new RoleKeyNoComma1786721598000().up(runnerOf(admin))).rejects.toThrow(/refusing: at least one existing core\.role key contains a comma/);
    });
    expect(await state()).toEqual([{ validated: true, def: ROLE_KEY_NO_COMMA_DEFINITION }]);
  });

  it('up() adds the validated constraint on a clean database and is a no-op on a re-run', async () => {
    await rolledBack(admin, async () => {
      await admin.query(`ALTER TABLE core.role DROP CONSTRAINT role_key_no_comma`);
      expect(await state()).toEqual([]);
      const migration = new RoleKeyNoComma1786721598000();
      await migration.up(runnerOf(admin));
      expect(await state()).toEqual([{ validated: true, def: ROLE_KEY_NO_COMMA_DEFINITION }]);
      await migration.up(runnerOf(admin));
      expect(await state()).toEqual([{ validated: true, def: ROLE_KEY_NO_COMMA_DEFINITION }]);
    });
  });

  it('up() refuses a same-named constraint that is not the expected one', async () => {
    await rolledBack(admin, async () => {
      await admin.query(`ALTER TABLE core.role DROP CONSTRAINT role_key_no_comma`);
      await admin.query(`ALTER TABLE core.role ADD CONSTRAINT role_key_no_comma CHECK (length(key) > 0)`);
      await expect(new RoleKeyNoComma1786721598000().up(runnerOf(admin))).rejects.toThrow(/not the expected one/);
    });
  });

  it('down() refuses while StaffShiftTeamMultiRole1786721600000 (the widened policy) is applied', async () => {
    const { rows } = await admin.query(`SELECT 1 FROM core.migrations WHERE name = 'StaffShiftTeamMultiRole1786721600000'`);
    expect(rows).toHaveLength(1);
    await rolledBack(admin, async () => {
      await expect(new RoleKeyNoComma1786721598000().down(runnerOf(admin))).rejects.toThrow(/StaffShiftTeamMultiRole1786721600000 is applied/);
    });
    expect(await state()).toEqual([{ validated: true, def: ROLE_KEY_NO_COMMA_DEFINITION }]);
  });
});
