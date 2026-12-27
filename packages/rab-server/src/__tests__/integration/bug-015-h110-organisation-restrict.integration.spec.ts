import 'reflect-metadata';
import { Client } from 'pg';

import { integrationTestDatabase, integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';
import { PAY_RATE_ORGANISATION_RESTRICT_FOREIGN_KEYS, PayRateOrganisationRestrict1786724760000 } from '../../database/typeorm/core/migrations/1786724760000-PayRateOrganisationRestrict';
import {
  SHIFT_RECORD_ORGANISATION_RESTRICT_FOREIGN_KEYS,
  ShiftRecordOrganisationRestrict1786724770000,
} from '../../database/typeorm/core/migrations/1786724770000-ShiftRecordOrganisationRestrict';
import {
  WORKER_EVENT_ORGANISATION_RESTRICT_FOREIGN_KEYS,
  WorkerEventOrganisationRestrict1786724780000,
} from '../../database/typeorm/core/migrations/1786724780000-WorkerEventOrganisationRestrict';
import { refusalOf } from './helpers/workspace-fixtures';

/**
 * BUG-015 follow-ups (owner H110 = the recommendation, 2026-12-27 22:40 UTC; SQL-REVIEW §123): 11 more foreign keys to
 * core.organisation are ON DELETE RESTRICT, in three migrations, so a hard delete of an organisation can never remove its
 * 6-year pay, shift and attendance-related records (A11):
 *  - F1 PayRateOrganisationRestrict1786724760000: staff_role_rate, venue_role_rate, shift_resolved_rate;
 *  - F2 ShiftRecordOrganisationRestrict1786724770000: shift, shift_assignment, shift_report, staff_profile, stored_file,
 *    shift_staff_review, report_export (NOT report_export_file: §123 F.3, it stays CASCADE);
 *  - F3 WorkerEventOrganisationRestrict1786724780000: worker_event.
 * What is pinned:
 *  - the deployed constraints are the validated RESTRICT keys, same names, column and key; report_export_file is still
 *    the validated CASCADE key, so its §88 grant wall still refuses every organisation delete (42501);
 *  - per table, with the privilege walls that block every organisation delete today lifted (inside a rolled-back
 *    transaction, as #452's spec): an organisation with one row there cannot be deleted (23503; 23001 on PG 18), the
 *    refusal names that table's constraint, and the row stays; under down()'s CASCADE the same delete erases them all;
 *  - with the deployed grants unchanged the delete is refused too; an organisation with no such row still deletes;
 *  - every statement the migrations send is the SQL-REVIEW §123 F.1 text; they are re-runnable, resume an interrupted
 *    run, round-trip, skip an absent table and refuse without crewflow authority;
 *  - the runtime login with no tenant context bound reads zero rows of every one of the 11 tables (RLS unchanged).
 * Fixtures as the disposable cluster's superuser. A row that only needs to exist is built from the table's own catalogue
 * (each NOT NULL column without a default gets a value of its type) with the table's CHECK constraints dropped and triggers
 * off (`SET LOCAL session_replication_role = replica`: its other references are left dangling, so the organisation has
 * nothing else that could refuse or cascade first); referential checks are back on (`origin`) before every DELETE. That is
 * the method of the §123 F.2 PG16 proof. Every write and every DDL is inside a transaction that is rolled back.
 */
jest.setTimeout(240_000);

const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;
const SFX = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

type Action = 'RESTRICT' | 'CASCADE';
type Pair = readonly [string, string];
type Migration = { up(q: never): Promise<void>; down(q: never): Promise<void> };

const SECTIONS: Array<{ section: string; make: () => Migration; keys: readonly Pair[] }> = [
  { section: 'F1 PayRateOrganisationRestrict1786724760000', make: () => new PayRateOrganisationRestrict1786724760000(), keys: PAY_RATE_ORGANISATION_RESTRICT_FOREIGN_KEYS },
  { section: 'F2 ShiftRecordOrganisationRestrict1786724770000', make: () => new ShiftRecordOrganisationRestrict1786724770000(), keys: SHIFT_RECORD_ORGANISATION_RESTRICT_FOREIGN_KEYS },
  { section: 'F3 WorkerEventOrganisationRestrict1786724780000', make: () => new WorkerEventOrganisationRestrict1786724780000(), keys: WORKER_EVENT_ORGANISATION_RESTRICT_FOREIGN_KEYS },
];
const ALL: readonly Pair[] = SECTIONS.flatMap((s) => s.keys);

/** SQL-REVIEW §123 F.1 ("The DDL of up(), written out"; down() the same with ON DELETE CASCADE), without the semicolon. */
const swap = ([t, c]: Pair, action: Action) =>
  `ALTER TABLE core.${t} DROP CONSTRAINT IF EXISTS ${c}, ADD CONSTRAINT ${c} FOREIGN KEY (organisation_id) REFERENCES core.organisation(id) ON DELETE ${action} NOT VALID`;
const validate = ([t, c]: Pair) => `ALTER TABLE core.${t} VALIDATE CONSTRAINT ${c}`;
const definition = (action: Action) => `FOREIGN KEY (organisation_id) REFERENCES core.organisation(id) ON DELETE ${action}`;

const STATE_SQL = `SELECT c.conrelid::regclass::text AS table, c.conname, c.confdeltype AS action, c.convalidated AS validated, pg_get_constraintdef(c.oid) AS definition
                     FROM pg_catalog.pg_constraint c
                    WHERE c.contype = 'f' AND c.confrelid = 'core.organisation'::regclass AND c.conname = ANY($1::text[])
                      AND c.connamespace = 'core'::regnamespace
                    ORDER BY 1`;

describeIfDb('BUG-015 follow-ups (H110): pay-rate, shift-record and worker_event rows block an organisation hard delete (ON DELETE RESTRICT)', () => {
  let admin: Client;
  let restrictRefused = '23503';
  let seq = 0;

  const state = async (keys: readonly Pair[] = ALL) =>
    (await admin.query(STATE_SQL, [keys.map(([, c]) => c)])).rows as Array<{ table: string; conname: string; action: string; validated: boolean; definition: string }>;
  const count = async (table: string, org: string): Promise<number> =>
    (await admin.query(`SELECT count(*)::int AS n FROM core.${table} WHERE organisation_id = $1`, [org])).rows[0].n as number;
  /** A new organisation with no user (user_organisation_id_fkey is RESTRICT by design and would refuse first). */
  const newOrganisation = async (label: string): Promise<string> => {
    seq += 1;
    const slug = `b015f-${label}-${SFX}-${seq}`.replace(/_/g, '-');
    return (await admin.query(`INSERT INTO core.organisation (name, slug) VALUES ($1::text, $1::text) RETURNING id`, [slug])).rows[0].id as string;
  };
  /**
   * One row of `table` for organisation `org`, built from its catalogue (see the header). Caller's transaction only.
   * `fixed` binds named columns (nullable or not) to real ids, so a test can build a real parent chain; returns the row.
   */
  const minimalRow = async (table: string, org: string, fixed: Readonly<Record<string, string>> = {}): Promise<Record<string, string>> => {
    const reg = `core.${table}`;
    const checks = (await admin.query(`SELECT conname FROM pg_catalog.pg_constraint WHERE conrelid = $1::regclass AND contype = 'c'`, [reg])).rows as Array<{ conname: string }>;
    // sql-injection-reviewed: the table name is a migration module constant; the constraint names come from the catalogue, quoted.
    for (const { conname } of checks) await admin.query(`ALTER TABLE core.${table} DROP CONSTRAINT ${admin.escapeIdentifier(conname)}`);
    const cols = (
      await admin.query(
        `SELECT a.attname, format_type(a.atttypid, a.atttypmod) AS ty, t.typtype,
                (SELECT e.enumlabel FROM pg_catalog.pg_enum e WHERE e.enumtypid = a.atttypid ORDER BY e.enumsortorder LIMIT 1) AS label
           FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_type t ON t.oid = a.atttypid
          WHERE a.attrelid = $1::regclass AND a.attnum > 0 AND NOT a.attisdropped AND a.attgenerated = '' AND a.attidentity = ''
            AND ((a.attnotnull AND NOT a.atthasdef) OR a.attname = ANY($2::text[]))
          ORDER BY a.attnum`,
        [reg, Object.keys(fixed)],
      )
    ).rows as Array<{ attname: string; ty: string; typtype: string; label: string | null }>;
    expect(cols.filter((c) => Object.prototype.hasOwnProperty.call(fixed, c.attname)).map((c) => c.attname).sort()).toEqual(Object.keys(fixed).sort());
    const params: unknown[] = [org];
    const value = (c: (typeof cols)[number]): string => {
      if (c.attname === 'organisation_id') return '$1::uuid';
      if (Object.prototype.hasOwnProperty.call(fixed, c.attname)) {
        params.push(fixed[c.attname]);
        return `$${params.length}::${c.ty}`;
      }
      if (c.typtype === 'e') {
        params.push(c.label);
        return `$${params.length}::${c.ty}`;
      }
      if (c.ty === 'uuid') return 'gen_random_uuid()';
      if (c.ty.startsWith('timestamp')) return 'now()';
      if (c.ty === 'date') return 'current_date';
      if (['integer', 'bigint', 'smallint'].includes(c.ty) || c.ty.startsWith('numeric')) return `1::${c.ty}`;
      if (c.ty === 'boolean') return 'false';
      if (c.ty === 'jsonb' || c.ty === 'json') return `'{}'::${c.ty}`;
      if (c.ty === 'bytea') return `'\\x00'::bytea`;
      if (c.ty.endsWith('[]')) return `'{}'::${c.ty}`;
      if (c.ty === 'interval') return `interval '1 hour'`;
      if (c.ty === 'tstzrange') return `tstzrange(now(), now() + interval '1 hour')`;
      if (c.ty === 'inet') return `'127.0.0.1'::inet`;
      return `'b015f-${seq}'::${c.ty}`;
    };
    const names = cols.map((c) => admin.escapeIdentifier(c.attname)).join(', ');
    const values = cols.map(value).join(', ');
    await admin.query('SET LOCAL session_replication_role = replica');
    // sql-injection-reviewed: the table name is a module constant; column names come from the catalogue, quoted; values are typed literals or bound.
    const [row] = (await admin.query(`INSERT INTO core.${table} (${names}) VALUES (${values}) RETURNING *`, params)).rows;
    await admin.query('SET LOCAL session_replication_role = origin');
    return row as Record<string, string>;
  };
  const exists = async (table: string, id: string): Promise<boolean> =>
    (await admin.query(`SELECT count(*)::int AS n FROM core.${table} WHERE id = $1`, [id])).rows[0].n === 1;
  /** A refusal's code, constraint and message (refusalOf drops the message). */
  const failureOf = async (p: Promise<unknown>): Promise<{ code: string; constraint?: string; message: string }> => {
    try {
      await p;
      return { code: 'ACCEPTED', message: '' };
    } catch (e) {
      const err = e as { code?: string; constraint?: string; message?: string };
      return { code: err.code ?? 'NO-CODE', constraint: err.constraint, message: err.message ?? '' };
    }
  };
  const AUTHORITY_SQL = `SELECT pg_has_role(current_user, 'crewflow', 'USAGE') AS ok`;
  /**
   * The walls that refuse every organisation delete today, as #452's spec lifts them, inside the caller's rolled-back
   * transaction only: crewflow has no DELETE / UPDATE on insert-only core.audit_log, rab_secure_owner no DELETE on
   * core.report_export_file. Lifted, the RESTRICT foreign keys are shown to hold on their own.
   */
  const removePrivilegeWalls = async (): Promise<void> => {
    await admin.query('GRANT DELETE, UPDATE ON core.audit_log TO crewflow');
    await admin.query('GRANT DELETE ON core.report_export_file TO rab_secure_owner');
  };
  /** A QueryRunner over the admin client, as the migrate child drives a `transaction = false` migration. */
  const runner = (sent: string[], isTransactionActive: boolean) => ({
    isTransactionActive,
    query: async (sql: string, params?: unknown[]) => {
      sent.push(sql);
      return (await admin.query(sql, params)).rows;
    },
  });
  const alters = (sent: string[]) => sent.filter((q) => q.startsWith('ALTER TABLE'));

  beforeAll(async () => {
    admin = new Client({ connectionString: integrationTestDatabase().adminUrl });
    await admin.connect();
    // PostgreSQL 18 reports an ON DELETE RESTRICT violation as restrict_violation (23001); 16 and 17 as 23503.
    restrictRefused = Number((await admin.query('SHOW server_version_num')).rows[0].server_version_num) >= 180000 ? '23001' : '23503';
  });

  afterAll(async () => {
    await admin?.query('ROLLBACK').catch(() => undefined);
    await admin?.end().catch(() => undefined);
  });

  it('the 11 deployed constraints are the validated ON DELETE RESTRICT foreign keys, same names, column and key (3 + 7 + 1)', async () => {
    expect(SECTIONS.map((s) => s.keys.length)).toEqual([3, 7, 1]);
    const rows = await state();
    expect(rows).toHaveLength(11);
    for (const [t, c] of ALL) {
      expect(rows.find((r) => r.conname === c)).toEqual({ table: `core.${t}`, conname: c, action: 'r', validated: true, definition: definition('RESTRICT') });
    }
  });

  it('report_export_file is NOT changed (SQL-REVIEW §123 F.3): still the validated CASCADE key, and its grant wall still refuses an empty organisation delete (42501)', async () => {
    expect(ALL.map(([t]) => t)).not.toContain('report_export_file');
    const [row] = (await admin.query(STATE_SQL, [['report_export_file_organisation_fkey']])).rows;
    expect(row).toEqual(expect.objectContaining({ table: 'core.report_export_file', action: 'c', validated: true, definition: definition('CASCADE') }));
    await admin.query('BEGIN');
    try {
      const org = await newOrganisation('wall');
      await admin.query('GRANT DELETE, UPDATE ON core.audit_log TO crewflow'); // only the audit_log wall lifted
      // The refusal is that wall itself: the cascade into report_export_file, as its owner without DELETE (not audit_log's).
      const refusal = await failureOf(admin.query(`DELETE FROM core.organisation WHERE id = $1`, [org]));
      expect(refusal.code).toBe('42501');
      expect(refusal.message).toMatch(/\breport_export_file\b/);
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  it.each(ALL.map(([t, c]) => [t, c]))(
    'core.%s: deleting an organisation with one row there is refused by %s (23503; 23001 on PG 18) with every privilege wall lifted, and the row stays',
    async (table, constraint) => {
      await admin.query('BEGIN');
      try {
        const org = await newOrganisation(table);
        await minimalRow(table, org);
        expect(await count(table, org)).toBe(1);
        await removePrivilegeWalls();
        await admin.query('SAVEPOINT b015f');
        await expect(refusalOf(admin.query(`DELETE FROM core.organisation WHERE id = $1`, [org]))).resolves.toEqual({ code: restrictRefused, constraint });
        await admin.query('ROLLBACK TO SAVEPOINT b015f');
        expect(await count(table, org)).toBe(1);
        expect((await admin.query('SELECT count(*)::int AS n FROM core.organisation WHERE id = $1', [org])).rows[0].n).toBe(1);
      } finally {
        await admin.query('ROLLBACK');
      }
    },
  );

  it('regression: under down() (ON DELETE CASCADE) of all three, with the walls lifted, the same delete erases a row of every one of the 11 tables', async () => {
    await admin.query('BEGIN');
    try {
      for (const s of [...SECTIONS].reverse()) await s.make().down(runner([], true) as never);
      const org = await newOrganisation('cascade');
      for (const [t] of ALL) await minimalRow(t, org);
      for (const [t] of ALL) expect(await count(t, org)).toBe(1);
      await removePrivilegeWalls();
      await admin.query(`DELETE FROM core.organisation WHERE id = $1`, [org]);
      for (const [t] of ALL) expect([t, await count(t, org)]).toEqual([t, 0]);
    } finally {
      await admin.query('ROLLBACK');
    }
    expect((await state()).every((r) => r.action === 'r' && r.validated)).toBe(true);
  });

  it('with the deployed privileges unchanged an organisation with a row in every one of the 11 tables is still refused, and the rows remain', async () => {
    await admin.query('BEGIN');
    try {
      const org = await newOrganisation('asis');
      for (const [t] of ALL) await minimalRow(t, org);
      await admin.query('SAVEPOINT b015f');
      const refusal = await refusalOf(admin.query(`DELETE FROM core.organisation WHERE id = $1`, [org]));
      // Refused by a RESTRICT key or, first, by the cascade into an owner without DELETE / a check without UPDATE (42501).
      expect(['23503', '23001', '42501']).toContain(refusal.code);
      await admin.query('ROLLBACK TO SAVEPOINT b015f');
      for (const [t] of ALL) expect([t, await count(t, org)]).toEqual([t, 1]);
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  it('control: an organisation with no such row is still deleted once the walls are lifted (only these links changed)', async () => {
    await admin.query('BEGIN');
    try {
      const org = await newOrganisation('empty');
      await removePrivilegeWalls();
      await admin.query(`DELETE FROM core.organisation WHERE id = $1`, [org]);
      expect((await admin.query('SELECT count(*)::int AS n FROM core.organisation WHERE id = $1', [org])).rows[0].n).toBe(0);
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  /**
   * The indirect paths (security review L2, as #549's shift → seat → attendance test). The organisation delete cascades
   * into a REAL parent (manager_workspace; venue and job_role), and that parent's own ON DELETE CASCADE key reaches the rate
   * row too. PostgreSQL queues the second-level cascade behind the first-level RI checks, so the rate table's RESTRICT key
   * must still see its row and refuse. Pinned here on every major CI runs (16/17/18), not only by the §123 F.2 PG16 proof.
   */
  it.each([
    ['staff_role_rate', 'organisation → manager_workspace → staff_role_rate'],
    ['shift_resolved_rate', 'organisation → manager_workspace → shift_resolved_rate'],
    ['venue_role_rate', 'organisation → venue / job_role → venue_role_rate'],
  ])(
    'the indirect path into core.%s (%s) also cascades, yet the RESTRICT key still refuses first and every row survives; deleting the parent alone does remove it',
    async (table) => {
      await admin.query('BEGIN');
      try {
        const org = await newOrganisation(`indirect-${table}`);
        const ws = (await minimalRow('manager_workspace', org)).id!;
        const parents: Array<[string, string]> = [['manager_workspace', ws]];
        let fixed: Record<string, string> = { workspace_id: ws };
        if (table === 'venue_role_rate') {
          const venue = (await minimalRow('venue', org, { workspace_id: ws })).id!;
          const role = (await minimalRow('job_role', org, { workspace_id: ws })).id!;
          parents.push(['venue', venue], ['job_role', role]);
          fixed = { ...fixed, venue_id: venue, job_role_id: role };
        }
        await minimalRow(table, org, fixed);
        expect(await count(table, org)).toBe(1);
        // The path is real: every parent is itself deleted by the organisation delete (its organisation key cascades), and
        // the rate table's key to it cascades too.
        const cascades = (
          await admin.query(
            `SELECT p.confrelid::regclass::text AS parent,
                    p.confdeltype AS child_action,
                    (SELECT o.confdeltype FROM pg_catalog.pg_constraint o
                      WHERE o.conrelid = p.confrelid AND o.contype = 'f' AND o.confrelid = 'core.organisation'::regclass) AS parent_action
               FROM pg_catalog.pg_constraint p
              WHERE p.conrelid = $1::regclass AND p.contype = 'f' AND p.confdeltype = 'c'`,
            [`core.${table}`],
          )
        ).rows as Array<{ parent: string; child_action: string; parent_action: string }>;
        for (const [parent] of parents.filter(([p]) => table !== 'venue_role_rate' || p !== 'manager_workspace')) {
          expect(cascades).toContainEqual({ parent: `core.${parent}`, child_action: 'c', parent_action: 'c' });
        }
        await removePrivilegeWalls();
        await admin.query('SAVEPOINT b015f');
        await expect(refusalOf(admin.query(`DELETE FROM core.organisation WHERE id = $1`, [org]))).resolves.toEqual({
          code: restrictRefused,
          constraint: `${table}_organisation_id_fkey`,
        });
        await admin.query('ROLLBACK TO SAVEPOINT b015f');
        expect(await count(table, org)).toBe(1);
        for (const [parent, id] of parents) expect([parent, await exists(parent, id)]).toEqual([parent, true]);
        // Control: the second-level key does reach the row. Deleting the parent alone (no organisation delete) removes it.
        const [parent, id] = parents[parents.length - 1]!;
        await admin.query(`DELETE FROM core.${parent} WHERE id = $1`, [id]);
        expect(await count(table, org)).toBe(0);
      } finally {
        await admin.query('ROLLBACK');
      }
    },
  );

  /**
   * THREAT-MODEL R4 (security review L1): a foreign-key action covers a row DELETE only. TRUNCATE … CASCADE ignores it,
   * and session_replication_role = replica switches the RI triggers off. Both stay superuser-only, so they are pinned as
   * refused for the runtime login itself (crewflow_owner in CI; it holds TRUNCATE on core.organisation through
   * rab_secure_owner, and is stopped by the audit_log wall and the FK references instead).
   */
  it('the runtime login cannot bypass the keys: TRUNCATE core.organisation (plain or CASCADE) and replica mode are refused (each attempt rolled back)', async () => {
    const app = new Client({ connectionString: integrationTestDatabase().appUrl });
    await app.connect();
    try {
      const attempt = async (sql: string) => {
        await app.query('BEGIN');
        try {
          return await failureOf(app.query(sql));
        } finally {
          await app.query('ROLLBACK');
        }
      };
      // Plain: referenced by foreign keys (0A000), or no TRUNCATE privilege at all (42501).
      expect(['0A000', '42501']).toContain((await attempt('TRUNCATE core.organisation')).code);
      const cascade = await attempt('TRUNCATE core.organisation CASCADE');
      expect(cascade.code).toBe('42501');
      expect(cascade.message).toMatch(/permission denied for table (organisation|audit_log)\b/);
      const replica = await attempt('SET LOCAL session_replication_role = replica');
      expect(replica.code).toBe('42501');
      expect(replica.message).toMatch(/session_replication_role/);
    } finally {
      await app.end().catch(() => undefined);
    }
  });

  it('the runtime login, as itself, has the authority only if it is crewflow_owner (the owner-login migration identity, owner decision 2026-11-04)', async () => {
    const app = new Client({ connectionString: integrationTestDatabase().appUrl });
    await app.connect();
    try {
      expect((await app.query(AUTHORITY_SQL)).rows[0].ok).toBe(integrationTestDatabase().app.login === 'crewflow_owner');
    } finally {
      await app.end().catch(() => undefined);
    }
  });

  it('RLS unchanged: the runtime login with no tenant context bound reads zero rows of each of the 11 tables while rows exist (rolled back)', async () => {
    await admin.query('BEGIN');
    try {
      const org = await newOrganisation('rls');
      for (const [t] of ALL) await minimalRow(t, org);
      // sql-injection-reviewed: the runtime login name comes from the validated test configuration, quoted as an identifier.
      await admin.query(`SET LOCAL ROLE ${admin.escapeIdentifier(integrationTestDatabase().app.login)}`);
      await admin.query(`SELECT set_config('rab.organisation_id', '', true), set_config('rab.workspace_id', '', true), set_config('rab.user_id', '', true)`);
      for (const [t] of ALL) {
        expect([t, (await admin.query(`SELECT count(*)::int AS n FROM core.${t}`)).rows[0].n]).toEqual([t, 0]);
      }
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  describe.each(SECTIONS)('$section', ({ make, keys }) => {
    it('is re-runnable: up() on the deployed state sends no ALTER TABLE, one short transaction per table', async () => {
      const sent: string[] = [];
      await make().up(runner(sent, false) as never);
      expect(alters(sent)).toEqual([]);
      expect(sent.filter((q) => q === 'BEGIN')).toHaveLength(keys.length);
      expect(sent.filter((q) => q === 'COMMIT')).toHaveLength(keys.length);
      expect(sent.filter((q) => q === `SET LOCAL lock_timeout = '10s'`)).toHaveLength(keys.length);
      expect((await state(keys)).every((r) => r.action === 'r' && r.validated)).toBe(true);
    });

    it('down() restores ON DELETE CASCADE and up() the validated RESTRICT, in the listed order, with exactly the SQL-REVIEW §123 F.1 statements (rolled back)', async () => {
      const sent: string[] = [];
      const migration = make();
      await admin.query('BEGIN');
      try {
        await migration.down(runner(sent, true) as never);
        expect((await state(keys)).map((r) => [r.action, r.validated, r.definition])).toEqual(Array(keys.length).fill(['c', true, definition('CASCADE')]));
        await migration.up(runner(sent, true) as never);
        expect((await state(keys)).map((r) => [r.action, r.validated, r.definition])).toEqual(Array(keys.length).fill(['r', true, definition('RESTRICT')]));
        // Inside a caller's transaction the migration never opens or ends one of its own.
        expect(sent.filter((q) => q === 'BEGIN' || q === 'COMMIT' || q === 'ROLLBACK')).toEqual([]);
        expect(alters(sent)).toEqual([...keys.flatMap((k) => [swap(k, 'CASCADE'), validate(k)]), ...keys.flatMap((k) => [swap(k, 'RESTRICT'), validate(k)])]);
        // Every other statement is one of the §123 F.1 reads.
        const others = sent.filter((q) => !q.startsWith('ALTER TABLE'));
        const allowed = [
          `SELECT pg_has_role(current_user, 'crewflow', 'USAGE') AS ok`,
          `SET LOCAL lock_timeout = '10s'`,
          ...keys.map(([t]) => `SELECT pg_catalog.to_regclass('core.${t}') IS NOT NULL AS present`),
        ];
        for (const q of others) {
          if (!allowed.includes(q)) expect(q).toMatch(/^SELECT c\.confdeltype AS action, c\.convalidated AS validated,\n/);
        }
      } finally {
        await admin.query('ROLLBACK');
      }
      expect((await state(keys)).every((r) => r.action === 'r' && r.validated)).toBe(true);
    });

    it('an interrupted run (the first table swapped, VALIDATE not yet run) resumes with VALIDATE only (rolled back)', async () => {
      const sent: string[] = [];
      const first = keys[0]!;
      await admin.query('BEGIN');
      try {
        await admin.query(swap(first, 'CASCADE'));
        await admin.query(swap(first, 'RESTRICT'));
        expect((await state([first]))[0]).toEqual(expect.objectContaining({ action: 'r', validated: false }));
        await make().up(runner(sent, true) as never);
        expect(alters(sent)).toEqual([validate(first)]);
        expect((await state(keys)).every((r) => r.action === 'r' && r.validated)).toBe(true);
      } finally {
        await admin.query('ROLLBACK');
      }
    });

    it('an absent table (C5) is skipped and the others still swap (rolled back)', async () => {
      const sent: string[] = [];
      const [absent] = keys[keys.length - 1]!;
      const migration = make();
      await admin.query('BEGIN');
      try {
        await migration.down(runner([], true) as never);
        await admin.query(`DROP TABLE core.${absent} CASCADE`);
        await migration.up(runner(sent, true) as never);
        const kept = keys.filter(([t]) => t !== absent);
        expect(alters(sent)).toEqual(kept.flatMap((k) => [swap(k, 'RESTRICT'), validate(k)]));
        expect((await state(keys)).map((r) => r.table)).toEqual(expect.not.arrayContaining([`core.${absent}`]));
        expect((await state(kept)).every((r) => r.action === 'r' && r.validated)).toBe(true);
      } finally {
        await admin.query('ROLLBACK');
      }
      expect(await state(keys)).toHaveLength(keys.length);
    });

    it('refuses to run without authority over the tables (the session cannot act as crewflow), before any DDL', async () => {
      const sent: string[] = [];
      const denied = {
        isTransactionActive: false,
        query: async (sql: string) => {
          sent.push(sql);
          return sql.includes('pg_has_role') ? [{ ok: false }] : [];
        },
      };
      await expect(make().up(denied as never)).rejects.toThrow(/must run as crewflow/);
      await expect(make().down(denied as never)).rejects.toThrow(/must run as crewflow/);
      expect(sent).toHaveLength(2);
    });

    it('on the real catalogue the request role crewflow_app has no authority: up() and down() throw after the one authority read, before any DDL (rolled back)', async () => {
      const sent: string[] = [];
      await admin.query('BEGIN');
      try {
        await admin.query('SET LOCAL ROLE crewflow_app');
        expect((await admin.query(AUTHORITY_SQL)).rows[0].ok).toBe(false);
        await expect(make().up(runner(sent, true) as never)).rejects.toThrow(/must run as crewflow/);
        await expect(make().down(runner(sent, true) as never)).rejects.toThrow(/must run as crewflow/);
        expect(sent).toEqual([AUTHORITY_SQL, AUTHORITY_SQL]);
      } finally {
        await admin.query('ROLLBACK');
      }
      expect((await state(keys)).every((r) => r.action === 'r' && r.validated)).toBe(true);
    });
  });
});
