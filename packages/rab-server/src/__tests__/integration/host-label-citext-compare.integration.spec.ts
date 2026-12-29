import 'reflect-metadata';
import { Client } from 'pg';

import {
  HOST_LABEL_CITEXT_COMPARE_AUTHORITY_SQL,
  ORGANISATION_SLUG_TAKEN_CITEXT_SIGNATURE_SQL,
  WORKSPACE_SUBDOMAIN_TAKEN_SIGNATURE_SQL,
} from '../../database/typeorm/core/host-label-citext-compare-sql';
import { integrationTestDatabase, integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';
import { OrganisationSlugReserved1786724530000 } from '../../database/typeorm/core/migrations/1786724530000-OrganisationSlugReserved';
import { HostLabelCitextCompare1786724560000 } from '../../database/typeorm/core/migrations/1786724560000-HostLabelCitextCompare';

/**
 * BUG-039 (HostLabelCitextCompare1786724560000, SQL-REVIEW §132, owner 2026-12-27 22:40): `core.organisation_slug_taken` and
 * `core.workspace_subdomain_taken` compare their citext columns with citext's own `OPERATOR(public.=)`. Their search_path
 * (`pg_catalog, core, pg_temp`) lacks `public`, so the bare `=` they used resolved to a case-sensitive `text = text` that
 * also could not use the unique index. §132 section 6, tests 1, 2, 4, 6 and 7 (3 is the existing suites, unchanged; 5 and
 * the fake-runner refusals are the static spec host-label-citext-compare.spec.ts):
 *  1. organisation: a stored `B039-Mixed-…` slug is taken for its lower- and upper-case forms (false before the fix);
 *  2. workspace: a stored subdomain that differs only in case, probed with a label host_label_status calls INVALID (so only
 *     the fixed EXISTS decides), is taken, and not taken with its own id excluded (false before the fix). The fixture
 *     bypasses the subdomain guard (session_replication_role = replica) inside a transaction that is rolled back (N2):
 *     a row written through the guard can never differ from a well-formed probe only in case;
 *  4. the function's compare shape uses the organisation slug unique index under the function's search_path; the bare form
 *     cannot (the regression "a bare = sneaks back");
 *  6. the migration refuses: without rab_secure_owner authority, before #550 (order guard), and when the CREATE OR REPLACE
 *     would change a function's signature, in up() and in down() (a drifted search_path or SECURITY INVOKER is never
 *     silently reset);
 *  7. down() / up() round-trip md5(prosrc) and the signature of both functions; re-running up() is a no-op.
 * No new table, so no RLS zero-rows case. Every fixture write is inside a transaction that is rolled back.
 * Test SQL: every statement this file runs is SQL-REVIEW §142 T1–T10, owner approved (H161, 2026-12-28 09:00 UTC), test only
 * and rolled back. A new or changed statement here goes back to the owner first.
 */
jest.setTimeout(120_000);

const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;
const NIL = '00000000-0000-0000-0000-000000000000';
const SIGNATURE = 'rab_secure_owner|definer=true|search_path=pg_catalog, core, pg_temp|crewflow:EXECUTE,crewflow_app:EXECUTE,rab_secure_owner:EXECUTE';
const FUNCTION_SEARCH_PATH = 'SET LOCAL search_path = pg_catalog, core, pg_temp';
/** A bare compare of a citext column with a parameter, as a PostgreSQL regex over prosrc (the shape this bug had). */
const BARE_CITEXT_COMPARE_PG = '\\m(slug|subdomain|email)\\s*=\\s*p_';
/**
 * Live functions with that bare compare under a search_path without `public`, known and reported, outside §132's scope:
 *  - auth_find_organisation_by_slug (OrganisationAuthProviders1786680100000): `GET /auth/config?org=` with a mixed-case slug
 *    answers the system providers instead of the organisation's (display only; reported to the lead 2026-12-28, no SQL here).
 * Anything else found fails this suite. Fixing one of these does not.
 */
const KNOWN_BARE_ELSEWHERE = new Set(['auth_find_organisation_by_slug']);

describeIfDb('BUG-039: host-label availability compares citext with citext (case-insensitive, index-backed)', () => {
  const sfx = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  let admin: Client;
  let app: Client;

  /** A QueryRunner over one client, inside the caller's transaction (TypeORM runs this migration in one). */
  const runner = (c: Client) => ({ isTransactionActive: true, query: async (sql: string, params?: unknown[]) => (await c.query(sql, params)).rows });
  const orgTaken = async (c: Client, slug: string, exclude: string): Promise<boolean> =>
    (await c.query('SELECT core.organisation_slug_taken($1, $2) AS t', [slug, exclude])).rows[0].t as boolean;
  const wsTaken = async (c: Client, subdomain: string, exclude: string | null): Promise<boolean> =>
    (await c.query('SELECT core.workspace_subdomain_taken($1, $2) AS t', [subdomain, exclude])).rows[0].t as boolean;
  const sig = async (c: Client, sql: string): Promise<string> => (await c.query(sql)).rows[0].sig as string;
  const bodies = async (c: Client): Promise<Record<string, string>> => {
    const { rows } = await c.query(
      `SELECT p.proname, md5(p.prosrc) AS h FROM pg_proc p
        WHERE p.oid IN (to_regprocedure('core.organisation_slug_taken(citext,uuid)'), to_regprocedure('core.workspace_subdomain_taken(citext,uuid)'))`,
    );
    return Object.fromEntries(rows.map((r) => [r.proname as string, r.h as string]));
  };
  /** Runs `body` on the admin connection inside a transaction that is always rolled back. */
  const rolledBack = async (body: () => Promise<void>): Promise<void> => {
    await admin.query('BEGIN');
    try {
      await body();
    } finally {
      await admin.query('ROLLBACK');
    }
  };
  /** Organisation + user + workspace with the subdomain guard bypassed (N2); only inside rolledBack. */
  const insertWorkspaceBypassingGuard = async (subdomain: string): Promise<string> => {
    await admin.query('SET LOCAL session_replication_role = replica');
    const { rows } = await admin.query(
      `WITH o AS (INSERT INTO core.organisation(name, slug) VALUES ($1::text, $1::text) RETURNING id),
            u AS (INSERT INTO core."user"(organisation_id, email, first_name, last_name, status)
                  SELECT id, $1::text || '@b039.invalid', 'B039', 'Owner', 'active' FROM o RETURNING id, organisation_id)
       INSERT INTO core.manager_workspace(organisation_id, owner_user_id, name, subdomain, status, schema_status)
       SELECT organisation_id, id, $1::text, $2::text, 'active', 'CREATING' FROM u RETURNING id`,
      [`b039-wsorg-${sfx}`, subdomain],
    );
    await admin.query('SET LOCAL session_replication_role = origin');
    return rows[0].id as string;
  };

  beforeAll(async () => {
    const db = integrationTestDatabase();
    admin = new Client({ connectionString: db.adminUrl });
    await admin.connect();
    app = new Client({ connectionString: db.appUrl });
    await app.connect();
  });

  afterAll(async () => {
    await admin?.query('ROLLBACK').catch(() => undefined);
    await app?.end().catch(() => undefined);
    await admin?.end().catch(() => undefined);
  });

  it('the deployed functions keep their signature and carry the fix (no bare citext compare left in either body)', async () => {
    expect(await sig(admin, WORKSPACE_SUBDOMAIN_TAKEN_SIGNATURE_SQL)).toBe(SIGNATURE);
    expect(await sig(admin, ORGANISATION_SLUG_TAKEN_CITEXT_SIGNATURE_SQL)).toBe(SIGNATURE);
    const { rows } = await admin.query(
      `SELECT proname, prosrc FROM pg_proc WHERE pronamespace = 'core'::regnamespace AND proname IN ('organisation_slug_taken', 'workspace_subdomain_taken')`,
    );
    expect(rows).toHaveLength(2);
    for (const r of rows) {
      expect(r.prosrc).toContain('OPERATOR(public.=) p_');
      expect(r.prosrc).not.toMatch(/\b(slug|subdomain)\s*=\s*p_/);
    }
    // BUG-016 (#550) is still there: the reserved-label check was not dropped.
    expect(rows.find((r) => r.proname === 'organisation_slug_taken')?.prosrc).toContain('core.host_label_is_reserved(v)');
  });

  it('1. organisation: a mixed-case stored slug is taken for its lower- and upper-case forms (false before the fix; rolled back)', async () => {
    const stored = `B039-Mixed-${sfx}`;
    await rolledBack(async () => {
      const { rows } = await admin.query('INSERT INTO core.organisation(name, slug) VALUES ($1::text, $1::text) RETURNING id', [stored]);
      const own = rows[0].id as string;
      for (const probe of [stored.toLowerCase(), stored.toUpperCase(), stored]) {
        expect(await orgTaken(admin, probe, NIL)).toBe(true);
        // An organisation's own slug, in any case, is not taken for itself (the exclusion is unchanged).
        expect(await orgTaken(admin, probe, own)).toBe(false);
      }
      // The same answer as the schema role crewflow_app (the runtime grant), inside this transaction.
      await admin.query('SAVEPOINT as_app');
      await admin.query('SET LOCAL ROLE crewflow_app');
      expect(await orgTaken(admin, stored.toLowerCase(), NIL)).toBe(true);
      await admin.query('ROLLBACK TO SAVEPOINT as_app');
      // Before the fix (down(): #550's body) the lower- and upper-case probes read as free; up() fixes it again.
      const migration = new HostLabelCitextCompare1786724560000();
      await migration.down(runner(admin) as never);
      expect(await orgTaken(admin, stored.toLowerCase(), NIL)).toBe(false);
      expect(await orgTaken(admin, stored.toUpperCase(), NIL)).toBe(false);
      expect(await orgTaken(admin, stored, NIL)).toBe(true);
      await migration.up(runner(admin) as never);
      expect(await orgTaken(admin, stored.toLowerCase(), NIL)).toBe(true);
    });
    expect(await orgTaken(app, stored.toLowerCase(), NIL)).toBe(false); // rolled back: nothing left behind
  });

  it('2. workspace: a subdomain differing only in case, probed with an INVALID label, is taken; not taken with its own id excluded (rolled back)', async () => {
    const stored = `B039_WS_${sfx}`.toUpperCase(); // `_` fails host_label_shape_ok, so host_label_status says INVALID
    const probe = stored.toLowerCase();
    await rolledBack(async () => {
      const id = await insertWorkspaceBypassingGuard(stored);
      expect((await admin.query('SELECT core.host_label_status($1, NULL) AS s', [probe])).rows[0].s).toBe('INVALID');
      expect(await wsTaken(admin, probe, null)).toBe(true);
      expect(await wsTaken(admin, probe, id)).toBe(false);
      expect(await wsTaken(admin, stored, id)).toBe(false);
      // Before the fix (down(): main's body) only the exact-case probe was taken.
      const migration = new HostLabelCitextCompare1786724560000();
      await migration.down(runner(admin) as never);
      expect(await wsTaken(admin, probe, null)).toBe(false);
      expect(await wsTaken(admin, stored, null)).toBe(true);
      await migration.up(runner(admin) as never);
      expect(await wsTaken(admin, probe, null)).toBe(true);
    });
  });

  it('4. the fixed compare uses the organisation slug unique index under the function search_path; the bare one cannot', async () => {
    const { rows: idx } = await admin.query(
      `SELECT c.relname FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = i.indkey[0]
        WHERE i.indrelid = 'core.organisation'::regclass AND i.indisunique AND i.indnatts = 1 AND a.attname = 'slug'`,
    );
    expect(idx).toHaveLength(1);
    const index = idx[0].relname as string;
    const plan = async (compare: string): Promise<string> => {
      let text = '';
      await rolledBack(async () => {
        await admin.query(FUNCTION_SEARCH_PATH);
        await admin.query('SET LOCAL enable_seqscan = off');
        const { rows } = await admin.query(
          `EXPLAIN (COSTS OFF) SELECT EXISTS (SELECT 1 FROM core.organisation WHERE ${compare} AND id <> '${NIL}'::uuid)`,
        );
        text = rows.map((r) => r['QUERY PLAN'] as string).join('\n');
      });
      return text;
    };
    // enable_seqscan = off may still pick a full index scan with a Filter; only an Index Cond on slug proves index use.
    const fixed = await plan(`slug OPERATOR(public.=) 'b039-plan'::public.citext`);
    expect(fixed).toContain(index);
    expect(fixed).toMatch(/Index Cond: \(slug OPERATOR\(public\.=\)/);
    const bare = await plan(`slug = 'b039-plan'::public.citext`);
    expect(bare).not.toMatch(/Index Cond: \(slug/);
    expect(bare).toMatch(/\(slug\)::text = /);
  });

  it('5 (catalogue). no other live core function compares slug / subdomain / email bare under a search_path without public, except the reported one', async () => {
    const { rows } = await admin.query(
      `SELECT p.proname FROM pg_proc p
        WHERE p.pronamespace = 'core'::regnamespace AND p.prosrc ~ $1
          AND NOT EXISTS (SELECT 1 FROM unnest(coalesce(p.proconfig, '{}')) c WHERE c LIKE 'search_path=%' AND c ~ '\\mpublic\\M')
        ORDER BY 1`,
      [BARE_CITEXT_COMPARE_PG],
    );
    const found = rows.map((r) => r.proname as string);
    expect(found.filter((n) => !KNOWN_BARE_ELSEWHERE.has(n))).toEqual([]);
    expect(found).not.toContain('organisation_slug_taken');
    expect(found).not.toContain('workspace_subdomain_taken');
  });

  it('6a. refuses without rab_secure_owner authority (the runtime schema role), before any DDL', async () => {
    const before = await bodies(admin);
    await rolledBack(async () => {
      await admin.query('SET LOCAL ROLE crewflow_app');
      await expect(new HostLabelCitextCompare1786724560000().up(runner(admin) as never)).rejects.toThrow(/must run as the bootstrap identity/);
    });
    await rolledBack(async () => {
      await admin.query('SET LOCAL ROLE crewflow_app');
      await expect(admin.query(HOST_LABEL_CITEXT_COMPARE_AUTHORITY_SQL)).rejects.toMatchObject({ code: '42501' });
    });
    expect(await bodies(admin)).toEqual(before);
  });

  it('6b. refuses when #550 (BUG-016) has not run first, so the reserved-label check is never dropped (rolled back)', async () => {
    await rolledBack(async () => {
      await new OrganisationSlugReserved1786724530000().down(runner(admin) as never);
      const preBug016 = await bodies(admin);
      await expect(new HostLabelCitextCompare1786724560000().up(runner(admin) as never)).rejects.toThrow(/not BUG-016's/);
      await expect(new HostLabelCitextCompare1786724560000().down(runner(admin) as never)).rejects.toThrow(/not BUG-016's/);
      expect(await bodies(admin)).toEqual(preBug016); // refused before any CREATE OR REPLACE
    });
  });

  it.each([
    ['up', 'a drifted search_path', 'workspace_subdomain_taken', `ALTER FUNCTION core.workspace_subdomain_taken(citext, uuid) SET search_path = pg_catalog, core, public, pg_temp`],
    ['up', 'SECURITY INVOKER', 'organisation_slug_taken', `ALTER FUNCTION core.organisation_slug_taken(citext, uuid) SECURITY INVOKER`],
    ['down', 'a drifted search_path', 'workspace_subdomain_taken', `ALTER FUNCTION core.workspace_subdomain_taken(citext, uuid) SET search_path = pg_catalog, core, public, pg_temp`],
    ['down', 'SECURITY INVOKER', 'organisation_slug_taken', `ALTER FUNCTION core.organisation_slug_taken(citext, uuid) SECURITY INVOKER`],
  ] as const)('6c. %s() refuses when the CREATE OR REPLACE would silently reset %s on %s (rolled back)', async (direction, _what, fn, drift) => {
    await rolledBack(async () => {
      await admin.query(drift);
      await expect(new HostLabelCitextCompare1786724560000()[direction](runner(admin) as never)).rejects.toThrow(new RegExp(`core\\.${fn}\\(citext, uuid\\)'s signature changed`));
    });
    expect(await sig(admin, WORKSPACE_SUBDOMAIN_TAKEN_SIGNATURE_SQL)).toBe(SIGNATURE);
    expect(await sig(admin, ORGANISATION_SLUG_TAKEN_CITEXT_SIGNATURE_SQL)).toBe(SIGNATURE);
  });

  it('7. down() then up() round-trips md5(prosrc) and the signature of both functions; re-running up() is a no-op (rolled back)', async () => {
    const before = await bodies(admin);
    expect(Object.keys(before).sort()).toEqual(['organisation_slug_taken', 'workspace_subdomain_taken']);
    const migration = new HostLabelCitextCompare1786724560000();
    await rolledBack(async () => {
      await migration.down(runner(admin) as never);
      const down = await bodies(admin);
      expect(down.organisation_slug_taken).not.toBe(before.organisation_slug_taken);
      expect(down.workspace_subdomain_taken).not.toBe(before.workspace_subdomain_taken);
      expect(await sig(admin, WORKSPACE_SUBDOMAIN_TAKEN_SIGNATURE_SQL)).toBe(SIGNATURE);
      expect(await sig(admin, ORGANISATION_SLUG_TAKEN_CITEXT_SIGNATURE_SQL)).toBe(SIGNATURE);
      await migration.up(runner(admin) as never);
      expect(await bodies(admin)).toEqual(before);
      await migration.up(runner(admin) as never);
      expect(await bodies(admin)).toEqual(before);
      expect(await sig(admin, WORKSPACE_SUBDOMAIN_TAKEN_SIGNATURE_SQL)).toBe(SIGNATURE);
      expect(await sig(admin, ORGANISATION_SLUG_TAKEN_CITEXT_SIGNATURE_SQL)).toBe(SIGNATURE);
    });
    expect(await bodies(admin)).toEqual(before);
  });
});
