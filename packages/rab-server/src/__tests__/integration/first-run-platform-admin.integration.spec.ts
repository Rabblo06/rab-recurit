/**
 * TW-11 / owner decision H66/H90 (a), SQL-REVIEW-DB-PRS.md §117 abuse cases, against REAL PostgreSQL with the WHOLE
 * migration chain applied.
 *
 * The first-run route is open only on an EMPTY install (no platform_admin row ever, no organisation, no user), which the
 * shared integration database never is. So this spec builds ONE disposable database from the full migration chain (the
 * template), then gives each case its own copy (CREATE DATABASE … TEMPLATE), exactly like release-floor.integration.spec.ts.
 * The runtime login is crewflow_owner (TEST_DATABASE_URL); fixtures and assertions use the cluster superuser.
 *
 *   SQL level (the two functions, as the runtime login):
 *     open before → true; 7: malformed email / empty name / bad slug / non-argon2id hash → 22023, nothing written;
 *     1: two concurrent calls → the second WAITS on the advisory lock, then CLOSED; one organisation, user and admin;
 *     3: only a revoked platform_admin row (and its user) → closed, never reopens;
 *     4: an organisation but no platform admin → closed;
 *     8: grants — PUBLIC and crewflow have no EXECUTE, crewflow_app has; owner rab_secure_owner, SECURITY DEFINER, pinned
 *        search_path; crewflow_app still cannot INSERT into core.platform_admin directly.
 *   Service level (FirstRunService on the disposable database, real AuditService / TenantContextService / argon2id):
 *     CREATED: an ACTIVE user with an argon2id hash, the platform_admin row, the CEO role + membership + manager profile,
 *     the two audit rows; 2/10: a second sign-up → null, nothing written, still closed; 11: a failure after the function
 *     call rolls everything back and the route stays open; concurrent sign-ups → exactly one admin;
 *     no tenant leak: with no tenant context bound, the runtime login reads zero rows of the new organisation's
 *     FORCE-RLS tables; §161 A: the name "API" is stored as org-api, and that slug passes the §91 check.
 *
 * GATED like release-floor: TEST_DATABASE_URL must be crewflow_owner and the admin URL the superuser of a cluster marked
 * crewflow.disposable_cluster=on (ci-server's ci-db build). Databases are created per run and dropped afterwards.
 */
import { randomBytes } from 'node:crypto';

import { Test, TestingModule } from '@nestjs/testing';
import { Client } from 'pg';
import { DataSource } from 'typeorm';
import { PostgresConnectionOptions } from 'typeorm/driver/postgres/PostgresConnectionOptions';

import { CommandModule } from '../../command/command.module';
import { AuditAction, AuditService } from '../../engine/core-modules/audit/audit.service';
import { PasswordHashingService } from '../../engine/core-modules/auth/services/password-hashing.service';
import { EnvironmentService } from '../../engine/core-modules/environment/environment.service';
import { InvitationRateLimitService } from '../../engine/core-modules/rate-limit/invitation-rate-limit.service';
import { TenantContextService } from '../../engine/core-modules/tenant/tenant-context.service';
import { coreDataSourceOptions } from '../../database/typeorm/core/core.datasource';
import { integrationTestDatabase } from '../../database/typeorm/core/integration-test-database-gate';
import { GuardedTarget, LockedMigrationOptions, runLockedMigrations } from '../../database/typeorm/scripts/migrate/locked-migration-runner';
import { FirstRunService } from '../../modules/identity/first-run/services/first-run.service';

jest.setTimeout(900_000);

const OWNER_URL = process.env.TEST_DATABASE_URL?.trim() ?? '';
const ADMIN_URL = integrationTestDatabase().adminUrl;
const RUN = integrationTestDatabase().app.login === 'crewflow_owner';
const describeIfOwnerCluster = RUN ? describe : describe.skip;

const RUN_ID = randomBytes(4).toString('hex');
const dbName = (kind: string) => `first_run_${RUN_ID}_${kind}`;
const qi = (name: string) => {
  if (!/^first_run_[0-9a-f]{8}_[a-z0-9]+$/.test(name)) throw new Error('not a database this spec creates');
  return `"${name}"`;
};
const withDb = (base: string, db: string) => {
  const u = new URL(base);
  u.pathname = `/${db}`;
  return u.toString();
};

const CREATE_SQL = `SELECT outcome, user_id, organisation_id FROM core.first_run_create_platform_admin($1::public.citext, $2, $3, $4, $5::public.citext, $6)`;
const HASH = '$argon2id$v=19$m=19456,t=2,p=1$c2FsdHNhbHRzYWx0$aGFzaGhhc2hoYXNoaGFzaGhhc2hoYXNoaGFzaA';
const GOOD: ReadonlyArray<string | null> = ['first@example.test', 'Ada', 'Lovelace', 'Analytical Engines', 'analytical-engines', HASH];
const STRONG = 'Correct-Horse-42-battery';

describeIfOwnerCluster('first-run: the first sign-up becomes the platform admin (§117, disposable databases, crewflow_owner)', () => {
  const created: string[] = [];
  const clients: Client[] = [];
  const dataSources: DataSource[] = [];
  let moduleRef: TestingModule;

  const adminQuery = async <T = Record<string, unknown>>(db: string, sql: string, params: unknown[] = []): Promise<T[]> => {
    const c = new Client({ connectionString: withDb(ADMIN_URL, db), application_name: 'first-run-spec-admin' });
    await c.connect();
    try {
      return (await c.query(sql, params)).rows as T[];
    } finally {
      await c.end();
    }
  };
  const ownerClient = async (db: string, name = 'first-run-spec-owner'): Promise<Client> => {
    const c = new Client({ connectionString: withDb(OWNER_URL, db), application_name: name });
    await c.connect();
    clients.push(c);
    return c;
  };
  const counts = async (db: string) =>
    (
      await adminQuery<{ orgs: number; users: number; admins: number }>(
        db,
        `SELECT (SELECT count(*) FROM core.organisation)::int AS orgs, (SELECT count(*) FROM core."user")::int AS users,
                (SELECT count(*) FROM core.platform_admin)::int AS admins`,
      )
    )[0]!;
  const isOpen = async (c: Client) => (await c.query<{ open: boolean }>('SELECT core.first_run_is_open() AS open')).rows[0]!.open;

  async function createDatabase(db: string, template?: string): Promise<void> {
    if (template) await adminQuery('postgres', 'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()', [template]);
    // sql-injection-reviewed: db and template pass qi() (this spec's own name pattern only), nothing else interpolated
    await adminQuery('postgres', `CREATE DATABASE ${qi(db)}${template ? ` TEMPLATE ${qi(template)}` : ''}`);
    created.push(db);
    // sql-injection-reviewed: db passes qi()
    await adminQuery('postgres', `ALTER DATABASE ${qi(db)} SET crewflow.disposable_test_database = 'true'`);
    // sql-injection-reviewed: db passes qi() (the provider grant of 01-crewflow-owner.sql, per database)
    await adminQuery(db, `GRANT CONNECT, CREATE, TEMPORARY ON DATABASE ${qi(db)} TO crewflow_owner WITH GRANT OPTION`);
  }

  const TPL = dbName('tpl');
  let seq = 0;
  /** A fresh, EMPTY, fully migrated copy for one case. */
  async function fresh(): Promise<string> {
    const db = dbName(`c${++seq}`);
    await createDatabase(db, TPL);
    return db;
  }

  /** FirstRunService over the given database as the runtime login; the rate limit and APP_URL are stubbed. */
  async function serviceOn(db: string, overrides: { audit?: AuditService } = {}): Promise<FirstRunService> {
    const base = coreDataSourceOptions as PostgresConnectionOptions;
    const runtime = new DataSource({ ...base, url: withDb(OWNER_URL, db), name: `first-run-${db}-${Math.random().toString(36).slice(2)}` });
    await runtime.initialize();
    dataSources.push(runtime);
    const rateLimit = { assertCanRedeem: jest.fn() } as unknown as InvitationRateLimitService;
    const env = { get: (key: string) => (key === 'APP_URL' ? 'https://crew.example.test' : undefined) } as unknown as EnvironmentService;
    return new FirstRunService(runtime, overrides.audit ?? moduleRef.get(AuditService), moduleRef.get(TenantContextService), moduleRef.get(PasswordHashingService), rateLimit, env);
  }
  const signUpInput = (email = 'ada@example.test') => ({ email, firstName: 'Ada', lastName: 'Lovelace', organisationName: 'Analytical Engines', password: STRONG });
  const meta = { ip: '203.0.113.7', userAgent: 'first-run-spec' };

  beforeAll(async () => {
    const [cluster] = await adminQuery<{ marker: string | null; superuser: boolean }>(
      'postgres',
      `SELECT current_setting('crewflow.disposable_cluster', true) AS marker, (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS superuser`,
    );
    if (cluster?.marker !== 'on' || !cluster.superuser) throw new Error('refusing: the admin URL is not the superuser of a disposable cluster');
    await createDatabase(TPL);
    const testSeam: LockedMigrationOptions['assertTarget'] = async (): Promise<GuardedTarget> => ({ target: 'test', app: { database: TPL, host: '127.0.0.1' } });
    await runLockedMigrations({
      label: 'first-run-template',
      env: { NODE_ENV: 'test', PG_DATABASE_URL: withDb(OWNER_URL, TPL) },
      dotenvValues: {},
      mode: 'apply',
      approvalMode: 'none',
      requireOwnerLogin: true,
      assertTarget: testSeam,
      log: () => undefined,
    });
    expect(await counts(TPL)).toEqual({ orgs: 0, users: 0, admins: 0 });
    moduleRef = await Test.createTestingModule({ imports: [CommandModule] }).compile();
  });

  afterAll(async () => {
    for (const c of clients) await c.end().catch(() => undefined);
    for (const ds of dataSources) if (ds.isInitialized) await ds.destroy().catch(() => undefined);
    await moduleRef?.close();
    for (const db of created.reverse()) {
      // sql-injection-reviewed: db passes qi()
      await adminQuery('postgres', `DROP DATABASE IF EXISTS ${qi(db)} WITH (FORCE)`).catch(() => undefined);
    }
  });

  describe('the two functions (SQL level, as the runtime login)', () => {
    it('abuse case 8: grants and ownership exactly as approved; the runtime login still cannot write core.platform_admin directly', async () => {
      const db = await fresh();
      const rows = await adminQuery(
        db,
        `SELECT p.proname AS name, pg_get_userbyid(p.proowner) AS owner, p.prosecdef AS definer, p.proconfig AS config,
                EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE') AS public,
                has_function_privilege('crewflow', p.oid, 'EXECUTE') AS crewflow,
                has_function_privilege('crewflow_app', p.oid, 'EXECUTE') AS app
           FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = 'core' AND p.proname IN ('first_run_is_open', 'first_run_create_platform_admin')
          ORDER BY p.proname`,
      );
      const expected = { owner: 'rab_secure_owner', definer: true, config: ['search_path=pg_catalog, pg_temp'], public: false, crewflow: false, app: true };
      expect(rows).toEqual([
        { name: 'first_run_create_platform_admin', ...expected },
        { name: 'first_run_is_open', ...expected },
      ]);

      const c = await ownerClient(db);
      await c.query('BEGIN');
      const { user_id } = (await c.query<{ user_id: string }>(CREATE_SQL, [...GOOD])).rows[0]!;
      // The runtime login itself (it inherits crewflow_app's and crewflow's privileges; its memberships do not allow SET ROLE):
      // outside the definer it cannot add a platform admin, not even for the user the function just created.
      await expect(c.query('INSERT INTO core.platform_admin (user_id, granted_by) VALUES ($1, NULL)', [user_id])).rejects.toMatchObject({ code: '42501' });
      await c.query('ROLLBACK');
      expect(await counts(db)).toEqual({ orgs: 0, users: 0, admins: 0 });
    });

    it('CREATED, then closed for good: open before, one row each, email lower-cased, names trimmed, ACTIVE; a second call → CLOSED', async () => {
      const db = await fresh();
      const c = await ownerClient(db);
      expect(await isOpen(c)).toBe(true);
      const first = (await c.query(CREATE_SQL, ['  First@Example.TEST ', ' Ada ', ' Lovelace ', ' Analytical Engines ', 'analytical-engines', HASH])).rows[0];
      expect(first).toMatchObject({ outcome: 'CREATED', user_id: expect.any(String), organisation_id: expect.any(String) });
      const [user] = await adminQuery(db, `SELECT email::text AS email, first_name, last_name, status, must_reset_password, email_verified_at, password_hash FROM core."user"`);
      expect(user).toEqual({ email: 'first@example.test', first_name: 'Ada', last_name: 'Lovelace', status: 'active', must_reset_password: false, email_verified_at: null, password_hash: HASH });
      expect(await adminQuery(db, 'SELECT granted_by, revoked_at FROM core.platform_admin')).toEqual([{ granted_by: null, revoked_at: null }]);

      expect((await c.query(CREATE_SQL, ['second@example.test', 'Eve', 'Intruder', 'Other', 'other', HASH])).rows).toEqual([{ outcome: 'CLOSED', user_id: null, organisation_id: null }]);
      expect(await isOpen(c)).toBe(false);
      expect(await counts(db)).toEqual({ orgs: 1, users: 1, admins: 1 });
    });

    it.each([
      ['a malformed email', 0, 'no-at-sign'],
      ['an empty first name', 1, '  '],
      ['an empty last name', 2, ''],
      ['a 121-character organisation name', 3, 'x'.repeat(121)],
      ['a bad slug', 4, '-Bad_Slug'],
      ['a non-argon2id hash', 5, '$2b$12$bcrypthashbcrypthashbcrypthashbcrypthashbcrypthas'],
      ['a NULL hash', 5, null],
    ] as const)('abuse case 7: %s → SQLSTATE 22023, nothing written, still open', async (_label, index, value) => {
      const db = await fresh();
      const c = await ownerClient(db);
      const args = [...GOOD];
      args[index] = value;
      await expect(c.query(CREATE_SQL, args)).rejects.toMatchObject({ code: '22023' });
      expect(await counts(db)).toEqual({ orgs: 0, users: 0, admins: 0 });
      expect(await isOpen(c)).toBe(true);
    });

    it('abuse case 1: two concurrent first-runs → the second waits on the advisory lock, then CLOSED; exactly one admin', async () => {
      const db = await fresh();
      const a = await ownerClient(db, 'first-run-race-a');
      const b = await ownerClient(db, 'first-run-race-b');
      const bPid = (await b.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
      await a.query('BEGIN');
      expect((await a.query(CREATE_SQL, [...GOOD])).rows[0]).toMatchObject({ outcome: 'CREATED' });

      const second = b.query(CREATE_SQL, ['second@example.test', 'Eve', 'Racer', 'Race Org', 'race-org', HASH]);
      // The second call is blocked on the same advisory lock while the first transaction is open.
      let waiting = false;
      for (let i = 0; i < 100 && !waiting; i++) {
        const [row] = await adminQuery<{ waiting: boolean }>(
          db,
          `SELECT EXISTS (SELECT 1 FROM pg_locks l WHERE l.pid = $1 AND l.locktype = 'advisory' AND NOT l.granted) AS waiting`,
          [bPid],
        );
        waiting = row!.waiting;
        if (!waiting) await new Promise((r) => setTimeout(r, 50));
      }
      expect(waiting).toBe(true);

      await a.query('COMMIT');
      expect((await second).rows).toEqual([{ outcome: 'CLOSED', user_id: null, organisation_id: null }]);
      expect(await counts(db)).toEqual({ orgs: 1, users: 1, admins: 1 });
      expect(await adminQuery(db, `SELECT email::text AS email FROM core."user"`)).toEqual([{ email: 'first@example.test' }]);
    });

    it('abuse case 3: an install whose only platform admin was revoked stays closed (never reopens)', async () => {
      const db = await fresh();
      const c = await ownerClient(db);
      await c.query(CREATE_SQL, [...GOOD]);
      await adminQuery(db, 'UPDATE core.platform_admin SET revoked_at = now()');
      expect(await adminQuery(db, 'SELECT count(*)::int AS n FROM core.platform_admin WHERE revoked_at IS NULL')).toEqual([{ n: 0 }]);
      expect(await isOpen(c)).toBe(false);
      expect((await c.query(CREATE_SQL, ['next@example.test', 'Eve', 'Next', 'Next Org', 'next-org', HASH])).rows[0]).toMatchObject({ outcome: 'CLOSED' });
      expect(await counts(db)).toEqual({ orgs: 1, users: 1, admins: 1 });
    });

    it('abuse case 4: an organisation but no platform admin (for example a CEO-only seed) → closed, nothing written', async () => {
      const db = await fresh();
      const c = await ownerClient(db);
      await adminQuery(db, `INSERT INTO core.organisation (name, slug) VALUES ('Seeded', 'seeded')`);
      expect(await isOpen(c)).toBe(false);
      expect((await c.query(CREATE_SQL, [...GOOD])).rows[0]).toMatchObject({ outcome: 'CLOSED' });
      expect(await counts(db)).toEqual({ orgs: 1, users: 0, admins: 0 });
    });
  });

  describe('FirstRunService (service level, real audit, tenant binding and argon2id)', () => {
    it('CREATED: ACTIVE user with an argon2id hash, the admin row, the CEO identity and both audit rows; then closed (2, 10)', async () => {
      const db = await fresh();
      const service = await serviceOn(db);
      expect(await service.isOpen()).toBe(true);
      expect(await service.signUp(signUpInput(), meta)).toEqual({ managerLoginUrl: 'https://crew.example.test/login' });

      const [user] = await adminQuery<{ id: string; status: string; hash: string }>(db, `SELECT id, status, password_hash AS hash FROM core."user"`);
      expect(user!.status).toBe('active');
      expect(user!.hash.startsWith('$argon2id$')).toBe(true);
      expect(await adminQuery(db, 'SELECT user_id FROM core.platform_admin WHERE revoked_at IS NULL')).toEqual([{ user_id: user!.id }]);
      expect(await adminQuery(db, `SELECT type FROM core.manager_profile WHERE user_id = $1`, [user!.id])).toEqual([{ type: 'ceo' }]);
      expect(await adminQuery(db, `SELECT count(*)::int AS n FROM core.organisation_member WHERE user_id = $1`, [user!.id])).toEqual([{ n: 1 }]);
      expect(await adminQuery(db, `SELECT r.key FROM core.user_role ur JOIN core.role r ON r.id = ur.role_id WHERE ur.user_id = $1`, [user!.id])).toEqual([{ key: 'ceo' }]);
      const audit = await adminQuery<{ action: string; actor_user_id: string; target_user_id: string | null; metadata: Record<string, unknown> }>(
        db,
        `SELECT action, actor_user_id, target_user_id, metadata FROM core.audit_log`,
      );
      expect(audit).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ action: AuditAction.ORGANISATION_CREATED, actor_user_id: user!.id, metadata: expect.objectContaining({ via: 'first_run', slug: 'analytical-engines' }) }),
          expect.objectContaining({
            action: AuditAction.PLATFORM_ADMIN_BOOTSTRAPPED,
            actor_user_id: user!.id,
            target_user_id: user!.id,
            metadata: { via: 'first_run_signup', ip: '203.0.113.7', userAgent: 'first-run-spec' },
          }),
        ]),
      );
      expect(JSON.stringify(audit)).not.toContain(STRONG);

      // 2 / 10: a second sign-up after the first → null (404), nothing written, no second first_run_signup audit row.
      expect(await service.signUp(signUpInput('eve@example.test'), meta)).toBeNull();
      expect(await service.isOpen()).toBe(false);
      expect(await counts(db)).toEqual({ orgs: 1, users: 1, admins: 1 });
      expect(await adminQuery(db, `SELECT count(*)::int AS n FROM core.audit_log WHERE metadata->>'via' = 'first_run_signup'`)).toEqual([{ n: 1 }]);
    });

    it('no tenant leak: with no tenant context bound the runtime login reads zero rows of the new organisation', async () => {
      const db = await fresh();
      const service = await serviceOn(db);
      await service.signUp(signUpInput(), meta);
      const c = await ownerClient(db);
      for (const table of ['manager_profile', 'user_role', 'organisation_member', 'audit_log']) {
        // sql-injection-reviewed: table is one of this spec's fixed literals
        const { rows } = await c.query<{ n: number }>(`SELECT count(*)::int AS n FROM core.${table}`);
        expect({ table, n: rows[0]!.n }).toEqual({ table, n: 0 });
      }
      expect(await adminQuery(db, 'SELECT count(*)::int AS n FROM core.manager_profile')).toEqual([{ n: 1 }]);
    });

    it('abuse case 11: a failure after the function call rolls back the organisation, the user and the admin row; still open', async () => {
      const db = await fresh();
      const real = moduleRef.get(AuditService);
      const failing = {
        record: jest.fn(async (...args: Parameters<AuditService['record']>) => {
          if (args[2] === AuditAction.PLATFORM_ADMIN_BOOTSTRAPPED) throw new Error('audit write failed');
          return real.record(...args);
        }),
      } as unknown as AuditService;
      const service = await serviceOn(db, { audit: failing });
      await expect(service.signUp(signUpInput(), meta)).rejects.toThrow('audit write failed');
      expect(await counts(db)).toEqual({ orgs: 0, users: 0, admins: 0 });
      expect(await adminQuery(db, 'SELECT count(*)::int AS n FROM core.audit_log')).toEqual([{ n: 0 }]);
      expect(await service.isOpen()).toBe(true);
    });

    it('§161 A abuse case: a reserved label ("API") never becomes the slug; the stored slug passes the §91 check', async () => {
      const db = await fresh();
      const service = await serviceOn(db);
      expect(await service.signUp({ ...signUpInput(), organisationName: 'API' }, meta)).toEqual({ managerLoginUrl: 'https://crew.example.test/login' });
      const [org] = await adminQuery<{ id: string; slug: string }>(db, 'SELECT id, slug::text AS slug FROM core.organisation');
      expect(org!.slug).toBe('org-api');
      // The same §91 statement the service runs, with the stored slug and the organisation's own id: neither reserved nor
      // taken by another organisation.
      const c = await ownerClient(db);
      const { rows } = await c.query<{ organisation_slug_taken: boolean }>('SELECT core.organisation_slug_taken($1, $2) AS organisation_slug_taken', [org!.slug, org!.id]);
      expect(rows).toEqual([{ organisation_slug_taken: false }]);
    });

    it('abuse case 1 (service level): concurrent sign-ups → exactly one created, every other one null', async () => {
      const db = await fresh();
      const service = await serviceOn(db);
      const results = await Promise.all(['a', 'b', 'c'].map((who) => service.signUp(signUpInput(`${who}@example.test`), meta)));
      expect(results.filter((r) => r !== null)).toHaveLength(1);
      expect(results.filter((r) => r === null)).toHaveLength(2);
      expect(await counts(db)).toEqual({ orgs: 1, users: 1, admins: 1 });
    });
  });
});
