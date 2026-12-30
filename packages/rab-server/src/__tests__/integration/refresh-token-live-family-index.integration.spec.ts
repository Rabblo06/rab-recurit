import { createHash } from 'node:crypto';

import { Client } from 'pg';

import { integrationTestDatabase, integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';
import { RefreshTokenLiveFamilyIndex1786724340000 } from '../../database/typeorm/core/migrations/1786724340000-RefreshTokenLiveFamilyIndex';
import {
  inspectLiveFamilyIndex,
  LIVE_FAMILY_INDEX_STATE_SQL,
  LiveFamilyIndexRow,
  REFRESH_TOKEN_LIVE_FAMILY_INDEX,
} from '../../database/typeorm/core/refresh-token-live-family-index-sql';
import { EnvironmentService } from '../../engine/core-modules/environment/environment.service';
import { SessionValidityService, usableUserSessionSql } from '../../engine/core-modules/auth/services/session-validity.service';
import { bindGucsSql } from '../../engine/core-modules/tenant/tenant-context.service';

/**
 * Backend speed work, Step 1 (RefreshTokenLiveFamilyIndex1786724340000): the per-request refresh-token family check must
 * read a handful of pages, not the session's whole rotation history.
 *
 * One family with N REVOKED rows (one per 15-minute rotation) and 1 live row, interleaved with 59 other families of the
 * same shape the way production interleaves them (rotations of many sessions land between two rotations of one session),
 * so the N history rows sit on ~N different heap pages. The whole suite runs once per history size (audit 2026-12-19,
 * owner test matrix): a fresh session (N = 0), the owner's 320 + 1, a 30-day session (960 + 1: 32 rotations a day, an
 * 8-hour working day) and a 90-day session (2,880 + 1). CI runs it on PostgreSQL 16 (ci-server) and on 16, 17 and 18
 * (ci-twenty-tests, catalogue matrix).
 * Every family check that runs on EVERY authenticated request is planned with EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) as the
 * role that really executes it:
 *
 *  - core.resolve_membership_for_session(sid) (AuthSecuritySnapshotService.resolveMembership): SECURITY DEFINER owned by
 *    rab_secure_owner, so its two family statements run as rab_secure_owner (RLS policy refresh_token_secure_owner_definer;
 *    FORCE RLS). Captured from the DEPLOYED function itself with auto_explain (log_nested_statements), called by the runtime
 *    login; and, from the deployed body (pg_proc.prosrc), each statement under a forced GENERIC plan (PL/pgSQL switches to
 *    a cached generic plan after five calls on one connection).
 *  - SessionValidityService.assertActive (and assertActiveReadOnly): the service's own statement text, run through the
 *    service with a manager that prefixes EXPLAIN, as the runtime login crewflow_owner (NOBYPASSRLS; the only LOGIN the
 *    API, Worker and CLI use since the owner-login architecture; crewflow_app is NOLOGIN) with the tenant GUCs
 *    AuthSecuritySnapshotService binds (bindCoreIdentityGucs = bindGucsSql) before it calls the service.
 *
 * Asserted for each: the refresh_token scan uses refresh_token_live_family_idx, finds exactly the 1 live row, and reads
 * fewer than 20 shared buffers (hit + read; execution, not planning), at every size. The same statements are also planned
 * with the index dropped inside the rolled-back transaction ("before"), printed, and, whenever the family has history
 * (N > 0), must read more than the new plan. A fresh family has nothing for the index to skip, so there the "before" plan
 * is printed only; the fresh case asserts that the index is used, finds the one row and stays under 20 buffers.
 *
 * A1 (owner decision 2026-12-19): the migration's definition check is run against the REAL catalog of this major: the
 * deployed index matches it (pinning the pg_get_indexdef / pg_get_expr text on 16, 17 and 18), the migration's up() is a
 * no-op over it, and same-named indexes with another column, no predicate, uniqueness or another table are reported as
 * mismatches (built and dropped inside a rolled-back transaction).
 *
 * Method as index-fix-claim-plans / load-test-list-indexes: the test cluster's superuser seeds synthetic rows in ONE
 * transaction that is always rolled back (replica mode skips the foreign-key and trigger checks of the synthetic parents),
 * ANALYZEs inside it, then `SET LOCAL ROLE` to the executing role. Only the plans' SHAPE and buffer counts are asserted;
 * timings are printed, never asserted.
 */
const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;
jest.setTimeout(300_000);

const ORG = '5e000000-0000-4000-8000-000000000001';
const USER = '5e000000-0000-4000-8000-0000000000a1';
const FAMILY = '5e000000-0000-4000-8000-0000000000f0';
const FAMILIES = 60;
/** History sizes: revoked rotations per family (each family also has its one live row). */
const SIZES: ReadonlyArray<{ label: string; revoked: number }> = [
  { label: 'fresh session: 0 revoked + 1 live', revoked: 0 },
  { label: 'owner case: 320 revoked + 1 live', revoked: 320 },
  { label: '30-day session: 960 revoked + 1 live', revoked: 960 },
  { label: '90-day session: 2,880 revoked + 1 live', revoked: 2880 },
];
/**
 * Fresh case only: unrelated history, so core.refresh_token has a production-like size before planning. Without it a
 * fresh seed is 60 one-row families, and on a near-empty table (ci-twenty-tests truncates core.organisation before this
 * step) the planner rightly reads the table without any index. PAD_FAMILIES other sessions (other users and families,
 * never the family under test), each with PAD_ROUNDS - 1 revoked rotations and its one live row, interleaved like the
 * main seed: 38,520 rows. Seeded in the fresh size's own transaction, which is rolled back (and the heap vacuumed) before
 * the next size starts, so the other sizes never see it. Every fresh assertion is the same as at the other sizes.
 */
const PAD_FAMILIES = 120;
const PAD_ROUNDS = 321;
const INDEX = 'refresh_token_live_family_idx';
const MAX_BUFFERS = 20;

type PlanNode = Record<string, unknown> & { Plans?: PlanNode[] };
interface ScanFact {
  nodeType: string;
  index: string | null;
  /** Index names in this scan's own subtree: an Index Scan names itself; a Bitmap Heap Scan names its Bitmap Index Scan children. */
  indexes: string[];
  rows: number;
  loops: number;
  buffers: number;
}
interface PlanFact {
  label: string;
  scans: ScanFact[];
  /** Shared hit + read of the whole statement (execution). */
  totalBuffers: number;
  /** Every index the plan names (a bitmap scan names it on its Bitmap Index Scan child). */
  indexes: string[];
  ms: number;
}

const buffersOf = (n: PlanNode) => Number(n['Shared Hit Blocks'] ?? 0) + Number(n['Shared Read Blocks'] ?? 0);

function walk(node: PlanNode, out: PlanNode[] = []): PlanNode[] {
  out.push(node);
  for (const child of node.Plans ?? []) walk(child, out);
  return out;
}

function factsOf(label: string, explainJson: unknown): PlanFact {
  const doc = (typeof explainJson === 'string' ? JSON.parse(explainJson) : explainJson) as Array<{ Plan: PlanNode; 'Execution Time'?: number }>;
  const top = doc[0]!;
  const scans = walk(top.Plan)
    .filter((n) => n['Relation Name'] === 'refresh_token')
    .map((n) => ({
      nodeType: String(n['Node Type']),
      index: (n['Index Name'] as string | undefined) ?? null,
      indexes: indexNamesIn(n),
      rows: Number(n['Actual Rows'] ?? 0),
      loops: Number(n['Actual Loops'] ?? 0),
      buffers: buffersOf(n),
    }));
  return { label, scans, totalBuffers: buffersOf(top.Plan), indexes: indexNamesOf(doc), ms: Number(top['Execution Time'] ?? 0) };
}

/** A bitmap scan names its index on the child Bitmap Index Scan, not on the heap node: collect index names over the subtree. */
function indexNamesOf(explainJson: unknown): string[] {
  const doc = (typeof explainJson === 'string' ? JSON.parse(explainJson) : explainJson) as Array<{ Plan: PlanNode }>;
  return indexNamesIn(doc[0]!.Plan);
}

function indexNamesIn(node: PlanNode): string[] {
  return walk(node)
    .map((n) => n['Index Name'] as string | undefined)
    .filter((n): n is string => Boolean(n));
}

function show(f: PlanFact): string {
  const scans = f.scans.map((s) => `${s.nodeType}${s.indexes.length ? ` using ${s.indexes.join(' + ')}` : ''} rows=${s.rows} loops=${s.loops} buffers=${s.buffers}`).join('; ');
  return `${f.label}: statement buffers=${f.totalBuffers} exec=${f.ms.toFixed(3)} ms | indexes=[${f.indexes.join(', ')}] | refresh_token: ${scans}`;
}

describeIfDb.each(SIZES)('Step 1 [$label]: refresh_token_live_family_idx serves every per-request family check (EXPLAIN as the executing role)', ({ revoked }) => {
  const ROUNDS = revoked + 1; // revoked rotations + the live row, per family
  /** The family has history for the index to skip: only then must the plan without the index read more. */
  const HISTORY = revoked > 0;
  let admin: Client;
  const report: string[] = [];

  /** Runs `body` in a savepoint that is always rolled back (role, GUCs, auto_explain settings and writes are undone). */
  let savepoints = 0;
  const inSavepoint = async <T>(body: () => Promise<T>): Promise<T> => {
    // A unique name per level, released after the rollback: nested calls (withoutIndex around a plan) must each undo exactly
    // their own work, so the outer rollback really restores the dropped index.
    const name = `step1_sp_${(savepoints += 1)}`;
    await admin.query(`SAVEPOINT ${name}`);
    try {
      return await body();
    } finally {
      await admin.query(`ROLLBACK TO SAVEPOINT ${name}`);
      await admin.query(`RELEASE SAVEPOINT ${name}`);
    }
  };

  /** AuthSecuritySnapshotService.build: bindCoreIdentityGucs (bindGucsSql, role '') as the runtime login, then the service. */
  const asRuntimeLogin = async (opts: { skipForeignKeyChecks?: boolean } = {}) => {
    // The synthetic token rows were inserted by THIS transaction, so PostgreSQL re-runs the foreign-key check even on an
    // UPDATE that leaves the key alone, and the synthetic user has no parent row: the UPDATE plans skip triggers (replica
    // mode, set by the superuser before the role switch). The scan plan is unaffected; trigger time is not in a plan node.
    if (opts.skipForeignKeyChecks) await admin.query(`SET LOCAL session_replication_role = replica`);
    await admin.query('SET LOCAL ROLE crewflow_owner');
    const { rows } = await admin.query(bindGucsSql(), [ORG, '', USER, '', '']);
    expect(rows[0].cu).toBe('crewflow_owner');
  };

  const explainJson = async (sql: string, params: unknown[]): Promise<unknown> => {
    const { rows } = await admin.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`, params);
    return rows[0]['QUERY PLAN'];
  };

  /** Without the new index: dropped inside the rolled-back transaction (superuser; the lock ends with the savepoint). */
  const withoutIndex = async <T>(body: () => Promise<T>): Promise<T> =>
    inSavepoint(async () => {
      // ACCESS EXCLUSIVE on core.refresh_token until the savepoint ends: fail fast rather than wait behind (or block) another
      // session sharing this database.
      await admin.query(`SET LOCAL lock_timeout = '5s'`);
      await admin.query(`DROP INDEX core.${INDEX}`);
      return body();
    });

  /** The deployed function body's two family statements, as standalone SQL with p_sid -> $1 (INTO removed). */
  const functionFamilyStatements = async (): Promise<Array<{ label: string; sql: string }>> => {
    const { rows } = await admin.query(
      `SELECT p.prosrc, p.prosecdef, pg_get_userbyid(p.proowner) AS owner FROM pg_proc p
        WHERE p.oid = 'core.resolve_membership_for_session(uuid)'::regprocedure`,
    );
    expect(rows[0].prosecdef).toBe(true);
    expect(rows[0].owner).toBe('rab_secure_owner');
    const src: string = rows[0].prosrc;
    const count = /SELECT count\(\*\) INTO v_families FROM \(([\s\S]*?)\) live;/.exec(src);
    const pick = /SELECT DISTINCT rt\.user_id, rt\.organisation_id INTO v_user, v_org([\s\S]*?);/.exec(src);
    expect(count).not.toBeNull();
    expect(pick).not.toBeNull();
    const param = (s: string) => s.replace(/\bp_sid\b/g, '$1').replace(/\s+/g, ' ').trim();
    const statements = [
      { label: 'resolve_membership_for_session: count of live (user, org) in the family', sql: param(`SELECT count(*) FROM (${count![1]}) live`) },
      { label: 'resolve_membership_for_session: the live (user, org) of the family', sql: param(`SELECT DISTINCT rt.user_id, rt.organisation_id ${pick![1]}`) },
    ];
    for (const s of statements) expect(s.sql).toMatch(/rt\.family_id = \$1 AND rt\.revoked_at IS NULL AND rt\.family_expires_at > now\(\)/);
    return statements;
  };

  /** Every refresh_token statement the deployed function runs, as auto_explain reports it (nested, ANALYZE + BUFFERS). */
  const functionPlansViaAutoExplain = async (): Promise<PlanFact[]> => {
    const notices: string[] = [];
    const onNotice = (n: { message?: string }) => notices.push(n.message ?? '');
    admin.on('notice', onNotice);
    try {
      return await inSavepoint(async () => {
        await admin.query(`LOAD 'auto_explain'`);
        await admin.query(
          `SELECT set_config('auto_explain.log_min_duration', '0', true), set_config('auto_explain.log_analyze', 'on', true),
                  set_config('auto_explain.log_buffers', 'on', true), set_config('auto_explain.log_timing', 'on', true),
                  set_config('auto_explain.log_nested_statements', 'on', true), set_config('auto_explain.log_format', 'json', true),
                  set_config('auto_explain.log_level', 'notice', true), set_config('client_min_messages', 'notice', true)`,
        );
        // The caller is the runtime login, before any tenant GUC is bound (resolveMembership runs first in build()).
        await admin.query('SET LOCAL ROLE crewflow_owner');
        const { rows } = await admin.query('SELECT user_id, organisation_id, workspace_id FROM core.resolve_membership_for_session($1)', [FAMILY]);
        expect(rows).toEqual([{ user_id: USER, organisation_id: ORG, workspace_id: null }]);
        const plans = notices
          .map((m) => /plan:\s*([\s\S]*)$/.exec(m)?.[1])
          .filter((j): j is string => Boolean(j))
          .map((j) => JSON.parse(j) as { 'Query Text': string; Plan: PlanNode })
          .filter((p) => /core\.refresh_token/.test(p['Query Text']));
        return plans.map((p, i) => factsOf(`auto_explain: resolve_membership_for_session family statement ${i + 1} (as rab_secure_owner)`, [p]));
      });
    } finally {
      admin.off('notice', onNotice);
    }
  };

  /** The service's own statement, run through the service with EXPLAIN prefixed; returns the plan JSON. */
  const servicePlan = async (method: 'assertActive' | 'assertActiveReadOnly'): Promise<unknown> => {
    const service = new SessionValidityService({ get: () => false } as unknown as EnvironmentService);
    let plan: unknown = null;
    const manager = {
      query: async (sql: string, params: unknown[]) => {
        plan = await explainJson(sql, params);
        // A fully live answer, so the service returns normally; the real answer is asserted separately below.
        return [{ live: true, session_exists: true, session_revoked: false, idle_expired: false, credential_mismatch: false }];
      },
    };
    const params = { userId: USER, organisationId: ORG, sid: FAMILY };
    if (method === 'assertActive') await service.assertActive(manager as never, params);
    else await service.assertActiveReadOnly(manager as never, params);
    expect(plan).not.toBeNull();
    return plan;
  };

  const expectFast = (f: PlanFact) => {
    expect(f.scans.length).toBeGreaterThan(0);
    for (const s of f.scans) {
      // The planner may read the index through an Index Scan or a Bitmap Heap Scan (CI's shared DB statistics
      // pick the bitmap form, whose index is named on the Bitmap Index Scan child): either way the index must be
      // under this refresh_token scan, and the buffer count below includes the child index reads.
      expect(s.indexes).toContain(INDEX);
      expect(s.rows * s.loops).toBe(1); // exactly the one live row of the family
      expect(s.buffers).toBeLessThan(MAX_BUFFERS);
    }
  };

  beforeAll(async () => {
    admin = new Client({ connectionString: integrationTestDatabase().adminUrl });
    await admin.connect();
    await admin.query('BEGIN');
    await admin.query(`SET LOCAL session_replication_role = replica`);
    await admin.query(`INSERT INTO core.organisation (id, name, slug) VALUES ($1, 'step1-rt', 'step1-rt-live-family')`, [ORG]);
    if (!HISTORY) {
      await admin.query(
        `INSERT INTO core.refresh_token (organisation_id, user_id, token_hash, application_target, family_id, expires_at, family_expires_at,
                                         revoked_at, created_at)
         SELECT $1::uuid, md5('pad-u' || (g % f.n))::uuid, md5('pad-t' || g), 'manager_web', md5('pad-f' || (g % f.n))::uuid,
                now() + interval '30 days', now() + interval '10 days',
                CASE WHEN g / f.n < f.r - 1 THEN now() - make_interval(mins => 15 * (f.r - 1 - g / f.n)) END,
                now() - make_interval(mins => 15 * (f.r - 1 - g / f.n))
           FROM (SELECT $2::int AS n, $3::int AS r) f, generate_series(0, $2::int * $3::int - 1) g ORDER BY g`,
        [ORG, PAD_FAMILIES, PAD_ROUNDS],
      );
    }
    // Round r of family f is row g = r * FAMILIES + f: physically interleaved like production rotations. Rounds 0..ROUNDS-2 are
    // rotated (revoked, replaced); round ROUNDS-1 is each family's one live row. Family 0 is the session under test.
    await admin.query(
      `INSERT INTO core.refresh_token (organisation_id, user_id, token_hash, application_target, family_id, expires_at, family_expires_at,
                                       revoked_at, created_at)
       SELECT $1::uuid, CASE WHEN g % f.n = 0 THEN $2::uuid ELSE md5('u' || (g % f.n))::uuid END, md5('t' || g),
              'manager_web', CASE WHEN g % f.n = 0 THEN $3::uuid ELSE md5('f' || (g % f.n))::uuid END,
              now() + interval '30 days', now() + interval '10 days',
              CASE WHEN g / f.n < f.r - 1 THEN now() - make_interval(mins => 15 * (f.r - 1 - g / f.n)) END,
              now() - make_interval(mins => 15 * (f.r - 1 - g / f.n))
         FROM (SELECT $4::int AS n, $5::int AS r) f, generate_series(0, $4::int * $5::int - 1) g ORDER BY g`,
      [ORG, USER, FAMILY, FAMILIES, ROUNDS],
    );
    await admin.query(
      `INSERT INTO core.user_session (id, organisation_id, user_id, application_target, absolute_expires_at, idle_expires_at, last_seen_at)
       VALUES ($1, $2, $3, 'manager_web', now() + interval '10 days', now() + interval '1 hour', now())`,
      [FAMILY, ORG, USER],
    );
    await admin.query(`SET LOCAL session_replication_role = origin`);
    await admin.query('ANALYZE core.refresh_token');
    await admin.query('ANALYZE core.user_session');
    const { rows } = await admin.query(
      `SELECT count(*)::int AS total, count(*) FILTER (WHERE revoked_at IS NULL)::int AS live FROM core.refresh_token WHERE family_id = $1`,
      [FAMILY],
    );
    expect(rows[0]).toEqual({ total: ROUNDS, live: 1 });
    // The padding exists only inside the fresh size's transaction: the other sizes must start without it (isolation).
    const pad = await admin.query(
      `SELECT count(*)::int AS n FROM core.refresh_token
        WHERE family_id IN (SELECT md5('pad-f' || k)::uuid FROM generate_series(0, $1::int - 1) k)`,
      [PAD_FAMILIES],
    );
    expect(pad.rows[0].n).toBe(HISTORY ? 0 : PAD_FAMILIES * PAD_ROUNDS);
  });

  afterAll(async () => {
    // eslint-disable-next-line no-console
    if (report.length) console.log(`refresh_token family checks (${FAMILIES} families x ${ROUNDS} rows):\n${report.join('\n')}`);
    await admin?.query('ROLLBACK').catch(() => undefined);
    // ANALYZE writes relpages/reltuples in place (not undone by the rollback): refresh them for the suites that follow, and
    // reclaim the rolled-back rows (up to ~173k at 90 days) so the next size and the suites after it start from a clean heap.
    await admin?.query('VACUUM (ANALYZE) core.refresh_token').catch(() => undefined);
    await admin?.query('VACUUM (ANALYZE) core.user_session').catch(() => undefined);
    await admin?.end().catch(() => undefined);
  });

  it('the index exists, is VALID, is owned by the table owner and has exactly the owner-approved definition', async () => {
    const { rows } = await admin.query(
      `SELECT i.indisvalid AND i.indisready AS ok, pg_get_userbyid(c.relowner) AS owner, pg_get_indexdef(i.indexrelid) AS def
         FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE c.oid = to_regclass('core.${INDEX}')`,
    );
    expect(rows).toEqual([
      {
        ok: true,
        owner: 'rab_secure_owner',
        def: `CREATE INDEX ${INDEX} ON core.refresh_token USING btree (family_id) WHERE (revoked_at IS NULL)`,
      },
    ]);
  });

  it('the runtime login is crewflow_owner (NOBYPASSRLS, not superuser) and core.refresh_token is FORCE RLS', async () => {
    const { rows } = await admin.query(
      `SELECT r.rolcanlogin, r.rolbypassrls, r.rolsuper, c.relforcerowsecurity, c.relrowsecurity
         FROM pg_roles r, pg_class c WHERE r.rolname = 'crewflow_owner' AND c.oid = 'core.refresh_token'::regclass`,
    );
    expect(rows).toEqual([{ rolcanlogin: true, rolbypassrls: false, rolsuper: false, relforcerowsecurity: true, relrowsecurity: true }]);
  });

  it('resolve_membership_for_session (SECURITY DEFINER, rab_secure_owner): both family statements of the deployed function use the index and read < 20 buffers', async () => {
    const after = await functionPlansViaAutoExplain();
    const before = await withoutIndex(functionPlansViaAutoExplain);
    for (const f of before) report.push(`BEFORE ${show(f)}`);
    for (const f of after) report.push(`AFTER  ${show(f)}`);
    expect(after).toHaveLength(2);
    after.forEach(expectFast);
    expect(before).toHaveLength(2);
    if (HISTORY) before.forEach((b, i) => expect(b.totalBuffers).toBeGreaterThan(after[i]!.totalBuffers));
  });

  it('the same two statements from the deployed body under a forced GENERIC plan (the cached PL/pgSQL plan), as rab_secure_owner', async () => {
    const statements = await functionFamilyStatements();
    const run = async () => {
      const out: PlanFact[] = [];
      for (const [i, s] of statements.entries()) {
        // A prepared statement is session state, not undone by a savepoint rollback: deallocated after the savepoint, so an
        // error inside it is reported as itself. The parameter is a constant of this file (FAMILY), never input.
        try {
          out.push(
            await inSavepoint(async () => {
              await admin.query(`SET LOCAL plan_cache_mode = force_generic_plan`);
              await admin.query('SET LOCAL ROLE rab_secure_owner');
              await admin.query(`PREPARE step1_fam_${i}(uuid) AS ${s.sql}`);
              const { rows } = await admin.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) EXECUTE step1_fam_${i}('${FAMILY}'::uuid)`);
              return factsOf(`generic plan: ${s.label}`, rows[0]['QUERY PLAN']);
            }),
          );
        } finally {
          await admin.query(`DEALLOCATE ALL`);
        }
      }
      return out;
    };
    const after = await run();
    const before = await withoutIndex(run);
    for (const f of before) report.push(`BEFORE ${show(f)}`);
    for (const f of after) report.push(`AFTER  ${show(f)}`);
    expect(after).toHaveLength(2);
    after.forEach(expectFast);
    if (HISTORY) before.forEach((b, i) => expect(b.totalBuffers).toBeGreaterThan(after[i]!.totalBuffers));
  });

  it.each(['assertActive', 'assertActiveReadOnly'] as const)(
    'SessionValidityService.%s: its own statement, as the runtime login crewflow_owner with the tenant GUCs, uses the index and reads < 20 buffers on refresh_token',
    async (method) => {
      const after = factsOf(`${method} (as crewflow_owner)`, await inSavepoint(async () => (await asRuntimeLogin(), servicePlan(method))));
      const before = factsOf(`${method} (as crewflow_owner)`, await withoutIndex(async () => (await asRuntimeLogin(), servicePlan(method))));
      report.push(`BEFORE ${show(before)}`);
      report.push(`AFTER  ${show(after)}`);
      expectFast(after);
      if (HISTORY) expect(before.scans.reduce((n, s) => n + s.buffers, 0)).toBeGreaterThan(after.scans.reduce((n, s) => n + s.buffers, 0));
    },
  );

  it('denial is unchanged with the index: once the live row is revoked, resolve_membership_for_session finds nothing and both checks refuse', async () => {
    await inSavepoint(async () => {
      // Revoke the family's one live row (superuser fixture write), then ask as the executing roles.
      await admin.query(`SET LOCAL session_replication_role = replica`);
      await admin.query(`UPDATE core.refresh_token SET revoked_at = now() WHERE family_id = $1 AND revoked_at IS NULL`, [FAMILY]);
      await admin.query(`SET LOCAL session_replication_role = origin`);
      await admin.query('SET LOCAL ROLE crewflow_owner');
      const resolved = await admin.query('SELECT user_id, organisation_id, workspace_id FROM core.resolve_membership_for_session($1)', [FAMILY]);
      expect(resolved.rows).toEqual([]);
      await admin.query(bindGucsSql(), [ORG, '', USER, '', '']);
      const service = new SessionValidityService({ get: () => false } as unknown as EnvironmentService);
      const manager = { query: async (sql: string, params: unknown[]) => (await admin.query(sql, params)).rows };
      await expect(service.assertActive(manager as never, { userId: USER, organisationId: ORG, sid: FAMILY })).rejects.toThrow('Please sign in again.');
      await expect(service.assertActiveReadOnly(manager as never, { userId: USER, organisationId: ORG, sid: FAMILY })).rejects.toThrow('Please sign in again.');
    });
  });

  it('the seeded session is really live for the runtime login: assertActive (real statement, no EXPLAIN) accepts it', async () => {
    await inSavepoint(async () => {
      await asRuntimeLogin();
      const service = new SessionValidityService({ get: () => false } as unknown as EnvironmentService);
      const manager = { query: async (sql: string, params: unknown[]) => (await admin.query(sql, params)).rows };
      await expect(service.assertActive(manager as never, { userId: USER, organisationId: ORG, sid: FAMILY })).resolves.toBeUndefined();
      await expect(service.assertActiveReadOnly(manager as never, { userId: USER, organisationId: ORG, sid: FAMILY })).resolves.toBeUndefined();
    });
  });

  it('other family queries on core.refresh_token (printed before/after; revoke-family and the Devices EXISTS use the index)', async () => {
    const other: Array<{ label: string; sql: string; params: unknown[]; expectIndex: boolean }> = [
      {
        // RefreshTokenService.revokeFamily: manager.update(RefreshToken, { familyId, revokedAt: IsNull() }, { revokedAt }) -
        // the form TypeORM sends. Logout, sign-in superseding a web session, admin session revoke.
        label: 'revokeFamily token UPDATE (logout, admin revoke)',
        sql: `UPDATE "core"."refresh_token" SET "revoked_at" = $1 WHERE ("family_id" = $2 AND "revoked_at" IS NULL)`,
        params: [new Date(), FAMILY],
        expectIndex: true,
      },
      {
        // Settings -> Profile -> Devices (ProfileService.listSessions): the per-session EXISTS of usableUserSessionSql.
        label: 'Devices list: usableUserSessionSql EXISTS per session',
        sql: `SELECT us.id FROM core.user_session us WHERE us.user_id = $1 AND ${usableUserSessionSql('us')}`,
        params: [USER],
        expectIndex: true,
      },
      {
        // RefreshTokenService.revokeOtherSessions ("log out all other devices"): filters by user, not by family.
        label: 'revokeOtherSessions UPDATE (by user, family excluded)',
        sql: `UPDATE core.refresh_token SET revoked_at = now() WHERE user_id = $1 AND family_id != $2 AND revoked_at IS NULL`,
        params: [USER, '5e000000-0000-4000-8000-0000000000ff'],
        expectIndex: false,
      },
      {
        // RefreshTokenService.renew (A10, TW-1a): the presented token's row, share-locked. By token_hash (unique), no family filter.
        label: 'renew: presented token row FOR SHARE (by token_hash)',
        sql: `SELECT * FROM "core"."refresh_token" WHERE "token_hash" = $1 FOR SHARE`,
        params: [createHash('md5').update(`t${(ROUNDS - 1) * FAMILIES}`).digest('hex')], // the live row of the family under test
        expectIndex: false,
      },
    ];
    for (const q of other) {
      const plan = async () =>
        inSavepoint(async () => (await asRuntimeLogin({ skipForeignKeyChecks: /^UPDATE/.test(q.sql) }), explainJson(q.sql, q.params)));
      const afterJson = await plan();
      const after = factsOf(q.label, afterJson);
      const before = factsOf(q.label, await withoutIndex(plan));
      report.push(`BEFORE ${show(before)}`);
      report.push(`AFTER  ${show(after)}`);
      if (q.expectIndex) {
        expect(indexNamesOf(afterJson)).toContain(INDEX);
        // The scan nodes only: an UPDATE's ModifyTable node is inclusive of its scan and adds the row/index writes.
        const scans = after.scans.filter((s) => s.nodeType !== 'ModifyTable');
        expect(scans.reduce((n, s) => n + s.buffers, 0)).toBeLessThan(MAX_BUFFERS);
      }
    }
  });
});

describeIfDb('A1: the migration verifies core.refresh_token_live_family_idx by its catalog definition, not its name (this PostgreSQL major)', () => {
  let client: Client;
  const rowsOf = async (sql: string, params: unknown[]) => (await client.query(sql, params)).rows as LiveFamilyIndexRow[];

  beforeAll(async () => {
    client = new Client({ connectionString: integrationTestDatabase().adminUrl });
    await client.connect();
  });

  afterAll(async () => {
    await client?.query('ROLLBACK').catch(() => undefined);
    await client?.end().catch(() => undefined);
  });

  /** Replaces the deployed index with a same-named one inside a transaction that is always rolled back (superuser fixture). */
  const withSameNamedIndex = async <T>(ddl: string | null, body: () => Promise<T>): Promise<T> => {
    await client.query('BEGIN');
    try {
      // ACCESS EXCLUSIVE on core.refresh_token until the rollback: fail fast rather than wait behind another session.
      await client.query(`SET LOCAL lock_timeout = '5s'`);
      await client.query(`DROP INDEX core.${INDEX}`);
      if (ddl) await client.query(ddl);
      return await body();
    } finally {
      await client.query('ROLLBACK');
    }
  };

  it('the deployed index has exactly the expected catalog definition (pins the pg_get_indexdef / pg_get_expr text on this major)', async () => {
    const { rows } = await client.query(LIVE_FAMILY_INDEX_STATE_SQL, [INDEX]);
    expect(rows).toEqual([
      {
        valid: true,
        ready: true,
        on_table: true,
        is_unique: false,
        column_count: 1,
        first_column: 'family_id',
        predicate: '(revoked_at IS NULL)',
        indexdef: REFRESH_TOKEN_LIVE_FAMILY_INDEX.indexdef,
      },
    ]);
    expect(REFRESH_TOKEN_LIVE_FAMILY_INDEX.indexdef).toBe(`CREATE INDEX ${INDEX} ON core.refresh_token USING btree (family_id) WHERE (revoked_at IS NULL)`);
    await expect(inspectLiveFamilyIndex(rowsOf)).resolves.toEqual({ state: 'VALID', mismatches: [] });
  });

  it("the real migration's up() accepts the deployed index and sends no CREATE or DROP (outside a transaction, as the migrate child runs it)", async () => {
    const sent: string[] = [];
    const qr = {
      isTransactionActive: false,
      query: async (sql: string, params?: unknown[]) => {
        sent.push(sql.replace(/\s+/g, ' ').trim());
        return (await client.query(sql, params)).rows;
      },
    };
    await new RefreshTokenLiveFamilyIndex1786724340000().up(qr as never);
    expect(sent.filter((q) => q.includes('FROM pg_index')).length).toBeGreaterThan(0);
    expect(sent.some((q) => /^(CREATE|DROP) INDEX/.test(q))).toBe(false);
    expect(sent[sent.length - 1]).toBe('RESET lock_timeout');
  });

  it('with no index of that name the probe reports ABSENT (the migration then builds it)', async () => {
    await withSameNamedIndex(null, async () => {
      await expect(inspectLiveFamilyIndex(rowsOf)).resolves.toEqual({ state: 'ABSENT', mismatches: [] });
    });
  });

  const sameNamed: ReadonlyArray<[string, string, RegExp]> = [
    ['another column', `CREATE INDEX ${INDEX} ON core.refresh_token (user_id) WHERE revoked_at IS NULL`, /^column: expected family_id, found user_id$/],
    ['no predicate (a full index)', `CREATE INDEX ${INDEX} ON core.refresh_token (family_id)`, /^partial predicate: expected \(revoked_at IS NULL\), found \(none/],
    ['another predicate', `CREATE INDEX ${INDEX} ON core.refresh_token (family_id) WHERE revoked_at IS NOT NULL`, /^partial predicate: expected .*, found \(revoked_at IS NOT NULL\)$/],
    // `id IS NULL` (the primary key) matches no row, so the unique build cannot fail on existing data.
    ['unique', `CREATE UNIQUE INDEX ${INDEX} ON core.refresh_token (family_id) WHERE revoked_at IS NULL AND id IS NULL`, /^uniqueness: expected not unique, found unique$/],
    ['another table', `CREATE INDEX ${INDEX} ON core.user_session (id)`, /^table: not on core\.refresh_token$/],
  ];

  it.each(sameNamed)('a same-named index with %s is a mismatch the migration refuses', async (_label, ddl, reason) => {
    await withSameNamedIndex(ddl, async () => {
      const found = await inspectLiveFamilyIndex(rowsOf);
      expect(found.state).toBe('VALID');
      expect(found.mismatches).toEqual(expect.arrayContaining([expect.stringMatching(reason)]));
      expect(found.mismatches).toEqual(expect.arrayContaining([expect.stringMatching(/^definition: expected /)]));
    });
  });
});
