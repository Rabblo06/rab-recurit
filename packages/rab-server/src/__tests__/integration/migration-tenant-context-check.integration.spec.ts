import 'reflect-metadata';
import { join } from 'node:path';
import { Client } from 'pg';

import { integrationTestDatabase, integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';

/**
 * §75: the static check tools/check-migration-tenant-context.cjs (ci-security, sql-injection-lint job) rests on three facts
 * about the database the migrations run against. A text scan cannot see them, so this suite proves them on a real database
 * built the owner-login way. It runs in every server suite job, so in BOTH layouts: the production owner-login layout (HWS
 * off, test-hws-off) and the post-HWS-cutover layout (HWS on, the default test job); the first test records which one.
 *   1. unscoped-count: every core table has row-level security except the check's NO_RLS_CORE_TABLES (and those have none),
 *      so "a count over core.<table> with no tenant context" is filtered for every table the rule flags;
 *   2. organisation-scan / unscoped-count: the migration identities (crewflow_owner, how every install migrates today, and
 *      crewflow, the separated layout) see ZERO rows of core.organisation and core.role_permission without a tenant context,
 *      while core.worker_list_organisations (the enumeration the check recommends) does list the organisation;
 *   3. the check itself passes on this tree (its frozen baseline matches).
 * Fixtures are written inside one transaction that is rolled back.
 */
jest.setTimeout(120_000);

const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;

// eslint-disable-next-line @typescript-eslint/no-require-imports
const check = require(join(__dirname, '..', '..', '..', '..', '..', 'tools', 'check-migration-tenant-context.cjs')) as {
  NO_RLS_CORE_TABLES: readonly string[];
  main: (argv?: string[]) => number;
};

describeIfDb('§75 the migration tenant-context check, against the live catalogue (integration)', () => {
  const { adminUrl } = RUN ? integrationTestDatabase() : ({} as never);
  let admin: Client;

  beforeAll(async () => {
    admin = new Client({ connectionString: adminUrl });
    await admin.connect();
  });

  afterAll(async () => {
    await admin?.end();
  });

  it('records the layout of this database', async () => {
    const { rows } = await admin.query(
      `SELECT to_regclass('core.hws_cutover_activation') IS NOT NULL AS has_table`,
    );
    const active = rows[0].has_table ? (await admin.query(`SELECT count(*)::int AS n FROM core.hws_cutover_activation`)).rows[0].n > 0 : false;
    // eslint-disable-next-line no-console
    console.log(`[§75 check] layout: ${active ? 'post-HWS-cutover' : 'owner-login, cutover not active'} (HWS_RUNTIME_ENABLED=${process.env.HWS_RUNTIME_ENABLED ?? 'unset'})`);
    expect(typeof active).toBe('boolean');
  });

  it('every core table has row-level security except exactly the NO_RLS_CORE_TABLES of the check', async () => {
    const { rows } = await admin.query(
      `SELECT c.relname AS name, c.relrowsecurity AS rls FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'core' AND c.relkind IN ('r', 'p') ORDER BY 1`,
    );
    const without = rows.filter((r) => !r.rls).map((r) => r.name as string);
    expect(without.sort()).toEqual([...check.NO_RLS_CORE_TABLES].filter((t) => rows.some((r) => r.name === t)).sort());
    expect(rows.length).toBeGreaterThan(50);
  });

  it.each(['crewflow_owner', 'crewflow'])('%s sees no organisation and no grant without a tenant context; worker_list_organisations lists them', async (identity) => {
    // The separated layout (migration-security harness) has no crewflow_owner: its migration identity is crewflow alone.
    if (!(await admin.query(`SELECT 1 FROM pg_roles WHERE rolname = $1`, [identity])).rowCount) {
      // eslint-disable-next-line no-console
      console.log(`[§75 check] ${identity} does not exist in this layout (separated); not applicable`);
      return;
    }
    await admin.query('BEGIN');
    try {
      const [{ id: org }] = (await admin.query(`INSERT INTO core.organisation (name, slug) VALUES ('tc-check', 'tc-check-' || substr(md5(random()::text), 1, 10)) RETURNING id`)).rows;
      const [{ id: role }] = (await admin.query(`INSERT INTO core.role (organisation_id, key, name, is_system) VALUES ($1, 'manager', 'Manager', true) RETURNING id`, [org])).rows;
      await admin.query(`INSERT INTO core.role_permission (role_id, permission_id, organisation_id) SELECT $1, p.id, $2 FROM core.permission p WHERE p.key = 'staff.view'`, [role, org]);
      const { rows: forced } = await admin.query(
        `SELECT c.relname AS name, c.relforcerowsecurity AS forced FROM pg_class c WHERE c.oid IN ('core.organisation'::regclass, 'core.role_permission'::regclass) ORDER BY 1`,
      );
      expect(forced).toEqual([
        { name: 'organisation', forced: true },
        { name: 'role_permission', forced: true },
      ]);

      await admin.query(`SET LOCAL ROLE ${identity}`);
      const [who] = (await admin.query(`SELECT r.rolsuper AS super, r.rolbypassrls AS bypass FROM pg_roles r WHERE r.rolname = current_user`)).rows;
      expect(who).toEqual({ super: false, bypass: false });
      expect((await admin.query(`SELECT count(*)::int AS n FROM core.organisation WHERE id = $1`, [org])).rows[0].n).toBe(0);
      expect((await admin.query(`SELECT count(*)::int AS n FROM core.role_permission WHERE organisation_id = $1`, [org])).rows[0].n).toBe(0);
      // The recommended enumeration does see it (keyset cursor just before it).
      const hex = (BigInt(`0x${String(org).replace(/-/g, '')}`) - 1n).toString(16).padStart(32, '0');
      const before = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
      expect((await admin.query(`SELECT l.organisation_id AS id FROM core.worker_list_organisations($1::uuid, 1) l`, [before])).rows).toEqual([{ id: org }]);
      // ... and once the organisation is bound, its grant is visible.
      await admin.query(`SELECT set_config('rab.organisation_id', $1, true)`, [org]);
      expect((await admin.query(`SELECT count(*)::int AS n FROM core.role_permission WHERE organisation_id = $1`, [org])).rows[0].n).toBe(1);
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  it('the check passes on this tree (frozen baseline exact, no new finding)', () => {
    const log = console.log;
    const err = console.error;
    const errors: string[] = [];
    console.log = () => undefined;
    console.error = (m: string) => void errors.push(m);
    try {
      expect({ exit: check.main([]), errors }).toEqual({ exit: 0, errors: [] });
    } finally {
      console.log = log;
      console.error = err;
    }
  });
});
