import { Client } from 'pg';

import {
  CORE_WORKSPACE_COPY_TABLES,
  DROPPED_CREWFLOW_FUNCTIONS,
  DROPPED_OTHER_TABLES,
  DROPPED_SECURE_FUNCTIONS,
} from '../../database/typeorm/core/drop-core-workspace-copies-sql';
import { integrationTestDatabase } from '../../database/typeorm/core/integration-test-database-gate';

/**
 * §84 C5 (owner-approved 2026-12-12), rab-workforce-architecture.md §5.4: the runtime login has no privilege on any old core
 * copy of a workspace table, because the tables do not exist. C4 deferred this test ("the old core copies are still in the
 * database and nothing reads them"); after DropCoreWorkspaceCopies1786724500000 the assertion is the strongest form: no
 * relation of that name in `core`, and a read or write by the runtime login fails with undefined_table (42P01) — never an
 * empty result that a later grant could turn into rows. Also: the nine cutover functions that read or fenced the copies and
 * core.hws_backfill_checkpoint are gone; the kept cutover objects (state, activation) are still there.
 */
const env = integrationTestDatabase();

describe('§5.4 / §84 C5: the old core copies of workspace tables do not exist', () => {
  let app: Client;
  let admin: Client;

  beforeAll(async () => {
    app = new Client({ connectionString: process.env.TEST_DATABASE_URL });
    admin = new Client({ connectionString: env.adminUrl });
    await app.connect();
    await admin.connect();
  });
  afterAll(async () => {
    await app?.end();
    await admin?.end();
  });

  it('no relation of any of the 23 names (or core.hws_backfill_checkpoint) exists in core', async () => {
    const { rows } = await admin.query<{ relname: string }>(
      `SELECT c.relname::text AS relname FROM pg_catalog.pg_class c
        WHERE c.relnamespace = 'core'::regnamespace AND c.relname = ANY ($1::text[]) ORDER BY 1`,
      [[...CORE_WORKSPACE_COPY_TABLES, ...DROPPED_OTHER_TABLES]],
    );
    expect(rows).toEqual([]);
  });

  it.each([...CORE_WORKSPACE_COPY_TABLES])('the runtime login reading or writing core.%s gets 42P01 (undefined_table)', async (table) => {
    for (const sql of [`SELECT 1 FROM core.${table} LIMIT 1`, `DELETE FROM core.${table} WHERE false`]) {
      await app.query('BEGIN');
      try {
        await expect(app.query(sql)).rejects.toMatchObject({ code: '42P01' });
      } finally {
        await app.query('ROLLBACK');
      }
    }
  });

  it('the runtime login holds no table privilege on any relation of those names anywhere in core', async () => {
    const { rows } = await app.query<{ n: number }>(
      `SELECT pg_catalog.count(*)::int AS n FROM pg_catalog.unnest($1::text[]) t
        WHERE pg_catalog.to_regclass('core.' || pg_catalog.quote_ident(t)) IS NOT NULL`,
      [[...CORE_WORKSPACE_COPY_TABLES]],
    );
    expect(rows[0]!.n).toBe(0);
  });

  it('the nine cutover functions that read or fenced the copies are gone; the state and activation tables are kept', async () => {
    const { rows } = await admin.query<{ fn: string; present: boolean }>(
      `SELECT f AS fn, pg_catalog.to_regprocedure(f) IS NOT NULL AS present FROM pg_catalog.unnest($1::text[]) f ORDER BY 1`,
      [[...DROPPED_CREWFLOW_FUNCTIONS, ...DROPPED_SECURE_FUNCTIONS]],
    );
    expect(rows.filter((r) => r.present)).toEqual([]);
    const { rows: kept } = await admin.query<{ state: boolean; activation: boolean }>(
      `SELECT pg_catalog.to_regclass('core.hws_cutover_state') IS NOT NULL AS state,
              pg_catalog.to_regclass('core.hws_cutover_activation') IS NOT NULL AS activation`,
    );
    expect(kept[0]).toEqual({ state: true, activation: true });
  });

  it('no function body and no policy still names a dropped core table', async () => {
    const re = `core\\.(${[...CORE_WORKSPACE_COPY_TABLES, ...DROPPED_OTHER_TABLES].join('|')})\\M`;
    const { rows } = await admin.query<{ bodies: number; policies: number }>(
      `SELECT (SELECT pg_catalog.count(*) FROM pg_catalog.pg_proc p WHERE p.prosrc ~ $1)::int AS bodies,
              (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy p
                WHERE (coalesce(pg_catalog.pg_get_expr(p.polqual, p.polrelid), '') || ' ' || coalesce(pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid), '')) ~ $1)::int AS policies`,
      [re],
    );
    expect(rows[0]).toEqual({ bodies: 0, policies: 0 });
  });
});
