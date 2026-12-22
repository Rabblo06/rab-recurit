import { healthyOwnerLoginPosture, OwnerLoginPostureFixture, ownerLoginPostureAnswer } from '../../__tests__/helpers/owner-login-posture-fake';
import { MARKER_PRESENT_SQL, MARKER_READ_SQL, Query } from '../deployment-identity/deployment-identity';
import {
  assertCreateRoleGate,
  assertVersionGate,
  BOOT_FACTS_SQL,
  DISPATCH_NOTIFY_SESSION_SQL,
  DISPATCH_NOTIFY_STORED_SQL,
  cliCommandFromArgv,
  DatabaseBootGateError,
  DatabaseUnreachableBootGateError,
  evaluateBootGates,
  EvaluateBootGatesInput,
  expectedRolesFor,
  FORCE_RLS_SPOT_CHECK_TABLES,
  FORCE_RLS_SQL,
  isDatabaseUnreachable,
  isNeonHost,
  isProductionProcess,
  neonSqlEditorLines,
  OWNER_LOGIN,
  parseBootFacts,
  RLS_DISABLED_TENANT_TABLES_SQL,
  ROUTINE_GRANTS_SQL,
  withDatabaseRetry,
} from './database-boot-gate-rules';
import { OWNER_CREATEROLE_MARK_PREFIX, OWNER_CREATEROLE_MARK_SQL_RE } from './owner-login-posture';
import { assertSchemaCompatible, assessSchemaCompatibility } from './schema-compatibility';

const PROD_ID = '6f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f';
const PROD_ENV = { NODE_ENV: 'production', RAB_RUNTIME_ENV: 'production', CREWFLOW_DEPLOYMENT_ENVIRONMENT: 'production', CREWFLOW_DEPLOYMENT_ID: PROD_ID };
/** Gate 6's client-side evidence of a verify-full session (what runDatabaseBootGates reads from the pg socket). */
const VERIFIED_TLS = { encrypted: true, authorized: true, verifyFullConfigured: true };

interface FakeDb {
  facts: Record<string, unknown>;
  markerPresent: boolean;
  markerRows: Array<Record<string, unknown>>;
  force: Array<Record<string, unknown>>;
  disabled: string[];
  /** The owner-login posture (role walk, inventory, objects) — healthy unless a spec plants a deviation. */
  posture: OwnerLoginPostureFixture;
}

function healthy(overrides: Partial<FakeDb> = {}, factOverrides: Record<string, unknown> = {}): FakeDb {
  return {
    facts: {
      // Owner-login architecture: every process connects as crewflow_owner, a member of the owner roles by design.
      who: 'crewflow_owner',
      login: 'crewflow_owner',
      super: false,
      bypassrls: false,
      login_privileged: false,
      login_repl_createdb: false,
      owns_database: false,
      member_of_database_owner: false,
      database_owner_role: false,
      database_owner: 'postgres',
      owner_roles: 'crewflow,rab_owner,rab_secure_owner',
      server_version_num: 160015,
      database: 'crewflow',
      extensions: 'btree_gist,citext,pg_trgm,pgcrypto,plpgsql,unaccent,uuid-ossp',
      ssl: false,
      ...factOverrides,
    },
    markerPresent: false,
    markerRows: [],
    force: FORCE_RLS_SPOT_CHECK_TABLES.map((relname) => ({ relname, enabled: true, forced: true })),
    disabled: [],
    posture: healthyOwnerLoginPosture(),
    ...overrides,
  };
}

/**
 * The host the gate's connection names, and where the fake markers below were bound (owner decision A). A listed compose
 * database service (final review F4: an unlisted single-label name is remote): security review H-1 refuses an ABSENT/UNBOUND
 * marker on a remote host outside tests, which is covered by its own case below.
 */
const GATE_HOST = 'devdb';

function fakeQuery(db: FakeDb): Query {
  return async (sql: string) => {
    if (sql === BOOT_FACTS_SQL) return [db.facts];
    const posture = ownerLoginPostureAnswer(sql, db.posture);
    if (posture) return posture;
    // Phase D wave 3 gate 1c (covered in database-boot-gate-rules.dispatch-notify.spec.ts): nothing stored, poll-mode session.
    if (sql === DISPATCH_NOTIFY_STORED_SQL) return [];
    if (sql === DISPATCH_NOTIFY_SESSION_SQL) return [{ dispatch_notify: null }];
    if (sql === MARKER_PRESENT_SQL) return [{ present: db.markerPresent, database: db.facts.database }];
    if (sql === MARKER_READ_SQL) return db.markerRows;
    if (sql === FORCE_RLS_SQL) return db.force;
    if (sql === RLS_DISABLED_TENANT_TABLES_SQL) return db.disabled.map((relname) => ({ relname }));
    // Phase D gate 8 (covered in database-boot-gate-rules.worker-identity.spec.ts): today's main schema — crewflow_app can
    // run the due-work functions; the dispatch-claim functions do not exist yet.
    if (sql === ROUTINE_GRANTS_SQL) return ['worker_claim_due_work', 'worker_complete_due_work', 'worker_reschedule_due_work'].map((name) => ({ name, can_execute: true }));
    throw new Error(`unexpected SQL ${sql.slice(0, 40)}`);
  };
}

function input(db: FakeDb, over: Partial<EvaluateBootGatesInput> = {}): EvaluateBootGatesInput {
  return {
    processName: 'api',
    env: { NODE_ENV: 'development' },
    query: fakeQuery(db),
    checkPendingMigrations: async () => undefined,
    connectionHost: GATE_HOST,
    ...over,
  };
}

async function refusedAt(promise: Promise<unknown>, gate: string, pattern: RegExp): Promise<void> {
  let error: unknown;
  try {
    await promise;
  } catch (e) {
    error = e;
  }
  expect(error).toBeInstanceOf(DatabaseBootGateError);
  expect((error as DatabaseBootGateError).gate).toBe(gate);
  expect((error as Error).message).toMatch(pattern);
  expect((error as Error).message).not.toMatch(/postgres:\/\//);
}

describe('database boot gates (fake connection)', () => {
  it('a healthy non-production database passes every gate; an unbound marker is a warning', async () => {
    const report = await evaluateBootGates(input(healthy()));
    expect(report).toMatchObject({ processName: 'api', role: 'crewflow_owner', serverVersionNum: 160015, identity: 'absent', tls: false });
    expect(report.warnings).toHaveLength(1);
  });

  it('identity, H-1: an absent or unbound marker on a dotted REMOTE host is refused for a non-production process unless it is explicitly a remote test database', async () => {
    const unbound = healthy({ markerPresent: true, markerRows: [] });
    for (const db of [healthy(), unbound]) {
      for (const processName of ['api', 'worker', 'provisioner', 'cli'] as const) {
        const asRole = db;
        await refusedAt(
          evaluateBootGates(input(asRole, { processName, cliCommand: processName === 'cli' ? 'bootstrap-admin' : undefined, connectionHost: 'db.gate.example.com' })),
          'identity',
          /connects to the remote host "db\.gate\.example\.com".*cannot be told apart from an unmarked production database/,
        );
      }
    }
    await expect(
      evaluateBootGates(input(healthy(), { processName: 'cli', cliCommand: 'bootstrap-admin', connectionHost: 'db.gate.example.com', env: { DB_TARGET: 'test', ALLOW_REMOTE_TEST_DATABASE: 'true' } })),
    ).resolves.toMatchObject({ identity: 'absent' });
    // N-2 / L-4: a RUNTIME never reads DB_TARGET, so the command allowance grants an API / Worker / provisioner nothing,
    // and NODE_ENV=test alone (no server-side disposable-test setting) is no exemption either.
    for (const processName of ['api', 'worker'] as const) {
      for (const env of [{ DB_TARGET: 'test', ALLOW_REMOTE_TEST_DATABASE: 'true' }, { NODE_ENV: 'test' }]) {
        await refusedAt(evaluateBootGates(input(healthy(), { processName, connectionHost: 'db.gate.example.com', env })), 'identity', /remote host "db\.gate\.example\.com"/);
      }
    }
    await expect(evaluateBootGates(input(healthy(), { connectionHost: '127.0.0.1' }))).resolves.toMatchObject({ identity: 'absent' });
  });

  it('role: refuses the wrong login, SET ROLE, superuser / BYPASSRLS / REPLICATION / CREATEDB and a crewflow_worker membership', async () => {
    // The legacy restricted logins are SCHEMA roles now: connecting as one of them is refused for every process.
    for (const legacy of ['crewflow_app', 'crewflow']) {
      await refusedAt(evaluateBootGates(input(healthy({}, { who: legacy, login: legacy }))), 'role', new RegExp(`connects as "${legacy}"; expected crewflow_owner`));
    }
    await refusedAt(evaluateBootGates(input(healthy({}, { who: 'crewflow_worker', login: 'crewflow_worker' }))), 'role', /schema role that holds the Worker-only/);
    await refusedAt(evaluateBootGates(input(healthy({}, { login: 'crewflow_migrator' }))), 'role', /SET ROLE is not accepted/);
    await refusedAt(evaluateBootGates(input(healthy({}, { super: true }))), 'role', /SUPERUSER or BYPASSRLS/);
    await refusedAt(evaluateBootGates(input(healthy({}, { bypassrls: true }))), 'role', /SUPERUSER or BYPASSRLS/);
    await refusedAt(evaluateBootGates(input(healthy({}, { login_privileged: true }))), 'role', /SUPERUSER or BYPASSRLS/);
    await refusedAt(evaluateBootGates(input(healthy({}, { login_repl_createdb: true }))), 'role', /REPLICATION or CREATEDB/);
    await refusedAt(evaluateBootGates(input(healthy({}, { worker_member: true }))), 'role', /member of crewflow_worker, which must have zero members/);
  });

  it('role (BC-01, owner-accepted §2): membership of the owner roles is the design now — it is NOT refused; the layout is checked instead', async () => {
    // Before: `owner_roles` non-empty refused at gate 1 ("member of rab_secure_owner, which own tables and bypass RLS").
    await expect(evaluateBootGates(input(healthy()))).resolves.toMatchObject({ role: 'crewflow_owner' });
  });

  it('role, owner-login inventory: a backdoor login, a reachable predefined role or an owner role turned LOGIN is refused', async () => {
    const backdoor = healthyOwnerLoginPosture();
    backdoor.foreignLogins = [{ login: 'monitoring_agent', reaches: 'rab_secure_owner' }];
    await refusedAt(evaluateBootGates(input(healthy({ posture: backdoor }))), 'role', /unexpected LOGIN role "monitoring_agent" can act as "rab_secure_owner"/);
    const predefined = healthyOwnerLoginPosture();
    predefined.reach.push({ role: 'pg_read_all_data', path: 'crewflow_owner>x>pg_read_all_data', super: false, bypassrls: false, createdb: false, replication: false, is_login: false });
    await refusedAt(evaluateBootGates(input(healthy({ posture: predefined }))), 'role', /predefined role "pg_read_all_data" is reachable/);
    const relogin = healthyOwnerLoginPosture();
    relogin.layout = relogin.layout.map((r) => (r.role === 'rab_secure_owner' ? { ...r, canlogin: true } : r));
    await refusedAt(evaluateBootGates(input(healthy({ posture: relogin }))), 'role', /owner role "rab_secure_owner" is LOGIN/);
  });

  it('objects (after the schema gate): a pre-auth table without FORCE or a rewritten definer policy is refused', async () => {
    const drift = healthyOwnerLoginPosture();
    drift.objectLines = ['not-forced|core.user|enable=true force=false'];
    await refusedAt(evaluateBootGates(input(healthy({ posture: drift }))), 'objects', /not-forced\|core\.user/);
    const policy = healthyOwnerLoginPosture();
    policy.definerPolicies = policy.definerPolicies.map((r) => (r.tbl === 'user_session' ? { ...r, qual: 'true' } : r));
    await refusedAt(evaluateBootGates(input(healthy({ posture: policy }))), 'objects', /core\.user_session: policy user_session_secure_owner_definer drifted/);
  });

  it('role, CLI: every command — and every process — expects the owner login only (the per-command role table is gone)', async () => {
    expect(OWNER_LOGIN).toBe('crewflow_owner');
    for (const [processName, cliCommand] of [['api'], ['worker'], ['provisioner'], ['cli', 'storage:reconcile'], ['cli', 'bootstrap-admin'], ['cli', undefined]] as const) {
      expect(expectedRolesFor(processName, cliCommand)).toEqual(['crewflow_owner']);
    }
    await expect(evaluateBootGates(input(healthy(), { processName: 'cli', cliCommand: 'bootstrap-admin' }))).resolves.toMatchObject({ role: 'crewflow_owner' });
    await refusedAt(
      evaluateBootGates(input(healthy({}, { who: 'crewflow_migrator', login: 'crewflow_migrator' }), { processName: 'cli', cliCommand: 'bootstrap-admin' })),
      'role',
      /expected crewflow_owner/,
    );
  });

  it('version: only PostgreSQL 16, 17 and 18 start (14, 15, 19 and 20 are refused with the supported range)', async () => {
    await refusedAt(evaluateBootGates(input(healthy({}, { server_version_num: 140011 }))), 'version', /refused: PostgreSQL 14 is not supported; use 16-18 \(PostgreSQL 16, 17 or 18\)\. \(server_version_num 140011\)$/);
    await refusedAt(evaluateBootGates(input(healthy({}, { server_version_num: 150008 }))), 'version', /refused: PostgreSQL 15 is not supported; use 16-18/);
    await refusedAt(evaluateBootGates(input(healthy({}, { server_version_num: 190000 }))), 'version', /refused: PostgreSQL 19 is not supported; use 16-18 \(PostgreSQL 16, 17 or 18\)\. \(server_version_num 190000\)$/);
    await refusedAt(evaluateBootGates(input(healthy({}, { server_version_num: 200002 }))), 'version', /refused: PostgreSQL 20 is not supported; use 16-18/);
    for (const v of [160000, 160015, 170006, 180001]) {
      await expect(evaluateBootGates(input(healthy({}, { server_version_num: v })))).resolves.toMatchObject({ serverVersionNum: v });
    }
  });

  it('version: assertVersionGate returns the supported major (runDatabaseBootGates selects its fingerprints)', () => {
    expect(assertVersionGate(parseBootFacts(healthy({}, { server_version_num: 170006 }).facts))).toBe(17);
    expect(assertVersionGate(parseBootFacts(healthy({}, { server_version_num: 180001 }).facts))).toBe(18);
    expect(() => assertVersionGate(parseBootFacts(healthy({}, { server_version_num: 190001 }).facts))).toThrow(/PostgreSQL 19 is not supported; use 16-18/);
    expect(() => assertVersionGate(parseBootFacts(healthy({}, { server_version_num: 140011 }).facts))).toThrow(/PostgreSQL 14 is not supported; use 16-18/);
  });

  it('extensions: each required extension must be installed (uuid-ossp is not required)', async () => {
    await refusedAt(evaluateBootGates(input(healthy({}, { extensions: 'btree_gist,citext,pgcrypto,plpgsql' }))), 'extensions', /missing: pg_trgm, unaccent/);
    await expect(evaluateBootGates(input(healthy({}, { extensions: 'btree_gist,citext,pg_trgm,pgcrypto,unaccent' })))).resolves.toBeDefined();
  });

  it('identity: a non-production process on a production-bound database is refused; production needs the matching marker', async () => {
    const prodBound = healthy({ markerPresent: true, markerRows: [{ environment: 'production', deployment_id: PROD_ID, bound_database: 'crewflow', bound_hosts: [GATE_HOST] }] });
    await refusedAt(evaluateBootGates(input(prodBound)), 'identity', /bound to production/);
    await refusedAt(evaluateBootGates(input(healthy(), { env: PROD_ENV })), 'identity', /production api process refuses to run: the database has no deployment identity marker/);
    // BC-11 (owner decision 2026-11-05): production with NO declaration skips the marker check (warning) and reaches the
    // next gate; with a declaration the exact match above still refuses.
    await refusedAt(evaluateBootGates(input(healthy(), { env: { NODE_ENV: 'production', RAB_RUNTIME_ENV: 'production' } })), 'tls', /does not verify the server certificate and host name/);
    // Production with the right marker but no TLS: the identity gate passes, the TLS gate refuses.
    await refusedAt(evaluateBootGates(input(prodBound, { env: PROD_ENV })), 'tls', /does not verify the server certificate and host name/);
    const tls = healthy({ markerPresent: true, markerRows: [{ environment: 'production', deployment_id: PROD_ID, bound_database: 'crewflow', bound_hosts: [GATE_HOST] }] }, { ssl: true });
    await expect(evaluateBootGates(input(tls, { env: PROD_ENV, clientTls: VERIFIED_TLS }))).resolves.toMatchObject({ identity: `production/${PROD_ID}`, tls: true, warnings: [] });
  });

  it('identity: a marker bound in another database or at another host (restore / clone / fork) is refused, production or not', async () => {
    const row = { environment: 'production', deployment_id: PROD_ID, bound_database: 'crewflow', bound_hosts: [GATE_HOST] };
    const tls = (r: Record<string, unknown>) => healthy({ markerPresent: true, markerRows: [r] }, { ssl: true });
    await refusedAt(evaluateBootGates(input(tls(row), { env: PROD_ENV, connectionHost: 'restored.gate.internal' })), 'identity', /bound at host "devdb".*db:bind-identity/);
    await refusedAt(evaluateBootGates(input(tls({ ...row, bound_database: 'crewflow_prod' }), { env: PROD_ENV })), 'identity', /bound in database "crewflow_prod"/);
    const ci = { environment: 'ci', deployment_id: PROD_ID, bound_database: 'crewflow', bound_hosts: [GATE_HOST] };
    await refusedAt(evaluateBootGates(input(tls(ci), { connectionHost: 'copy.gate.internal' })), 'identity', /bound at host/);
    await expect(evaluateBootGates(input(tls(ci)))).resolves.toMatchObject({ identity: `ci/${PROD_ID}` });
  });

  // Owner decision 2026-11-19: in production the login must not own the database it serves (directly, through a role, or
  // as pg_database_owner). Each refusal on its own; outside production a rab_owner-owned dev/test database still boots.
  it.each([
    [{ owns_database: true, member_of_database_owner: true, database_owner_role: true, database_owner: 'crewflow_owner' }, /"crewflow_owner" owns the current database/],
    [{ member_of_database_owner: true, database_owner: 'rab_owner' }, /"crewflow_owner" is a member of "rab_owner", the owner of the current database/],
    [{ database_owner_role: true }, /"crewflow_owner" is a member of pg_database_owner/],
    // Fail closed: a facts row without the ownership columns is refused in production, never passed.
    [{ owns_database: undefined, member_of_database_owner: undefined, database_owner_role: undefined }, /owns the current database/],
  ])('role: production refuses a login that owns the database (%p)', async (over, pattern) => {
    const bound = { environment: 'production', deployment_id: PROD_ID, bound_database: 'crewflow', bound_hosts: [GATE_HOST] };
    const db = healthy({ markerPresent: true, markerRows: [bound] }, { ssl: true, ...over });
    await refusedAt(evaluateBootGates(input(db, { env: PROD_ENV })), 'role', pattern);
    // The same database outside production boots (dev and test databases are owned by rab_owner, a role the login is in).
    await expect(evaluateBootGates(input(healthy({}, { ...over })))).resolves.toMatchObject({ role: 'crewflow_owner' });
  });

  // Gate 6 (owner instruction 2026-11-19, provider-neutral): "trust our side of the connection". Verified client TLS (chain +
  // host name, under a verify-full config) satisfies it whatever pg_stat_ssl says; otherwise the backend must report TLS.
  describe('tls: verified client-side TLS satisfies gate 6 whatever pg_stat_ssl says; nothing provider-specific', () => {
    const bound = { environment: 'production', deployment_id: PROD_ID, bound_database: 'crewflow', bound_hosts: [GATE_HOST] };
    const db = (ssl: boolean | null) => healthy({ markerPresent: true, markerRows: [bound] }, { ssl });
    const VERIFIED = { encrypted: true, authorized: true, verifyFullConfigured: true };
    it('backend ssl=false (a TLS-terminating proxy) + verified client TLS -> boots, with one warning', async () => {
      const report = await evaluateBootGates(input(db(false), { env: PROD_ENV, clientTls: VERIFIED }));
      expect(report.tls).toBe(false);
      expect(report.warnings.join(' ')).toMatch(/verified TLS on the client side \(certificate chain and host name\), which is what gate 6 trusts/);
    });
    it('backend ssl=true + verified client TLS -> boots, no warning; backend ssl=null (no row) + verified -> boots', async () => {
      expect((await evaluateBootGates(input(db(true), { env: PROD_ENV, clientTls: VERIFIED }))).warnings).toEqual([]);
      await expect(evaluateBootGates(input(db(null), { env: PROD_ENV, clientTls: VERIFIED }))).resolves.toMatchObject({ tls: null });
    });
    it.each([
      ['no client TLS state', undefined],
      ['client TLS not authorized (chain or host name not verified)', { ...VERIFIED, authorized: false }],
      ['authorized, but the config did not demand verification (rejectUnauthorized false / a foreign identity check)', { ...VERIFIED, verifyFullConfigured: false }],
      ['no client TLS at all', { encrypted: false, authorized: false, verifyFullConfigured: true }],
    ])('DENIAL: backend ssl=false and %s -> refused', async (_label, clientTls) => {
      await refusedAt(evaluateBootGates(input(db(false), { env: PROD_ENV, clientTls })), 'tls', /does not verify the server certificate and host name|not using verified TLS/);
    });
    // Security review L-1 (PR #257): pg_stat_ssl.ssl=true alone no longer passes; the client config must have verified.
    it.each([
      ['no client TLS state', undefined],
      ['an unverified config (rejectUnauthorized false: PG_SSL_ALLOW_SELF_SIGNED / no-verify)', { encrypted: true, authorized: false, verifyFullConfigured: false }],
      ['an unverified config whose socket still says authorized', { encrypted: true, authorized: true, verifyFullConfigured: false }],
    ])('DENIAL: backend ssl=TRUE but %s -> refused', async (_label, clientTls) => {
      await refusedAt(evaluateBootGates(input(db(true), { env: PROD_ENV, clientTls })), 'tls', /does not verify the server certificate and host name/);
    });
    it("DENIAL: the two production classifiers disagree (RAB_RUNTIME_ENV=' production'): the process says production, the factory did not, and allowed self-signed; gate 6 refuses", async () => {
      const env = { ...PROD_ENV, NODE_ENV: 'development', RAB_RUNTIME_ENV: ' production', PG_SSL_ALLOW_SELF_SIGNED: 'true' };
      await refusedAt(evaluateBootGates(input(db(true), { env, clientTls: { encrypted: true, authorized: false, verifyFullConfigured: false } })), 'tls', /does not verify the server certificate and host name/);
    });
    it('the factory classification alone (connectionProduction) makes gate 6 production for a process that does not say so', async () => {
      await expect(evaluateBootGates(input(healthy({}, { ssl: false })))).resolves.toMatchObject({ tls: false });
      await refusedAt(evaluateBootGates(input(healthy({}, { ssl: false }), { connectionProduction: true })), 'tls', /does not verify the server certificate and host name/);
      await expect(evaluateBootGates(input(healthy({}, { ssl: false }), { connectionProduction: true, clientTls: VERIFIED_TLS }))).resolves.toMatchObject({ tls: false });
    });
    it('review I-4: NODE_TLS_REJECT_UNAUTHORIZED=0 is refused in production, even with a verified session', async () => {
      await refusedAt(evaluateBootGates(input(db(true), { env: { ...PROD_ENV, NODE_TLS_REJECT_UNAUTHORIZED: '0' }, clientTls: VERIFIED_TLS })), 'tls', /NODE_TLS_REJECT_UNAUTHORIZED=0/);
      await expect(evaluateBootGates(input(db(true), { env: { ...PROD_ENV, NODE_TLS_REJECT_UNAUTHORIZED: '1' }, clientTls: VERIFIED_TLS }))).resolves.toMatchObject({ tls: true });
      await expect(evaluateBootGates(input(healthy({}, { ssl: true }), { env: { NODE_ENV: 'development', NODE_TLS_REJECT_UNAUTHORIZED: '0' } }))).resolves.toMatchObject({ tls: true });
    });
    it('the decision never reads the host (a Neon host gets no special treatment either way)', async () => {
      const neon = 'ep-cool-darkness-123456.eu-west-2.aws.neon.tech';
      const neonDb = healthy({ markerPresent: true, markerRows: [{ ...bound, bound_hosts: [neon] }] }, { ssl: false });
      await refusedAt(evaluateBootGates(input(neonDb, { env: PROD_ENV, connectionHost: neon })), 'tls', /does not verify the server certificate and host name/);
      await expect(evaluateBootGates(input(neonDb, { env: PROD_ENV, connectionHost: neon, clientTls: VERIFIED }))).resolves.toMatchObject({ tls: false });
    });
  });

  it('identity: the runtime never honours the production bootstrap flag', async () => {
    await refusedAt(
      evaluateBootGates(input(healthy(), { env: { ...PROD_ENV, CREWFLOW_DEPLOYMENT_IDENTITY_BOOTSTRAP: 'unbound-production-database', PG_EXPECTED_DATABASE_NAME: 'crewflow' } })),
      'identity',
      /honoured only by production database commands/,
    );
  });

  it('force-rls: a spot-check table without FORCE, a missing one, or a tenant table without RLS is refused', async () => {
    const force = FORCE_RLS_SPOT_CHECK_TABLES.map((relname) => ({ relname, enabled: true, forced: relname !== 'shift' }));
    await refusedAt(evaluateBootGates(input(healthy({ force }))), 'force-rls', /core\.shift enable=true force=false/);
    await refusedAt(evaluateBootGates(input(healthy({ force: force.filter((r) => r.relname !== 'payslip') }))), 'force-rls', /core\.payslip missing/);
    await refusedAt(evaluateBootGates(input(healthy({ disabled: ['venue_role_rate'] }))), 'force-rls', /venue_role_rate has organisation_id but RLS disabled/);
  });

  it('tls: only enforced in production (CLI production = DB_TARGET=production)', async () => {
    expect(isProductionProcess('api', { NODE_ENV: 'production' })).toBe(true);
    expect(isProductionProcess('worker', { RAB_RUNTIME_ENV: 'production' })).toBe(true);
    expect(isProductionProcess('cli', { NODE_ENV: 'production' })).toBe(false);
    expect(isProductionProcess('cli', { DB_TARGET: 'production' })).toBe(true);
    await expect(evaluateBootGates(input(healthy({}, { ssl: null })))).resolves.toMatchObject({ tls: null });
  });

  it('pending migrations: any failure of the pending check is a refusal at that gate', async () => {
    await refusedAt(
      evaluateBootGates(input(healthy(), { checkPendingMigrations: async () => Promise.reject(new Error('Refusing to start the api process: 1 migration(s) are not applied: X1')) })),
      'pending-migrations',
      /1 migration\(s\) are not applied/,
    );
  });

  it('schema compatibility (gate 7): the check sees whether the process is production; its warnings reach the report', async () => {
    const seen: boolean[] = [];
    const report = await evaluateBootGates(
      input(healthy(), {
        processName: 'worker',
        checkPendingMigrations: async ({ production }) => {
          seen.push(production);
          return { warnings: ['the migration ledger is AHEAD of this code by 1 migration(s)'] };
        },
      }),
    );
    expect(seen).toEqual([false]);
    // The unbound-marker warning first (identity gate), then gate 7's.
    expect(report.warnings).toHaveLength(2);
    expect(report.warnings[1]).toBe('the migration ledger is AHEAD of this code by 1 migration(s)');
  });

  it('schema compatibility (gate 7): a SchemaCompatibilityError keeps its own gate name (pending-migrations or schema-compatibility)', async () => {
    const code = ['A1786000000000', 'B1786000000100'];
    const interleaved = assessSchemaCompatibility('api', { expected: code, applied: [...code, 'X1786000000050'] }, { production: false });
    await refusedAt(
      evaluateBootGates(input(healthy(), { checkPendingMigrations: async () => assertSchemaCompatible(interleaved, 'api process') && undefined })),
      'schema-compatibility',
      /another branch's migration chain or the wrong database/,
    );
    const pending = assessSchemaCompatibility('api', { expected: code, applied: [code[0]!] }, { production: false });
    await refusedAt(
      evaluateBootGates(input(healthy(), { checkPendingMigrations: async () => assertSchemaCompatible(pending, 'api process') && undefined })),
      'pending-migrations',
      /1 migration\(s\) are not applied: B1786000000100/,
    );
  });

  it('provisioner (in-process now): expects the owner login like every process, and keeps every other role rule', async () => {
    await expect(evaluateBootGates(input(healthy(), { processName: 'provisioner' }))).resolves.toMatchObject({ processName: 'provisioner', role: 'crewflow_owner' });
    await refusedAt(evaluateBootGates(input(healthy({}, { who: 'crewflow', login: 'crewflow' }), { processName: 'provisioner' })), 'role', /connects as "crewflow"; expected crewflow_owner/);
    await refusedAt(evaluateBootGates(input(healthy({}, { super: true }), { processName: 'provisioner' })), 'role', /SUPERUSER or BYPASSRLS/);
    await refusedAt(evaluateBootGates(input(healthy({}, { login: 'crewflow_migrator' }), { processName: 'provisioner' })), 'role', /SET ROLE is not accepted/);
    // Production is the runtime's own declaration, as for the jobs child; TLS is then required.
    expect(isProductionProcess('provisioner', { NODE_ENV: 'production' })).toBe(true);
    await refusedAt(evaluateBootGates(input(healthy(), { processName: 'provisioner', env: PROD_ENV })), 'identity', /production provisioner process refuses to run/);
  });

  it('provisioner: a ledger ahead of the code is a refusal for it, while the API only warns', async () => {
    const code = ['A1786000000000'];
    const facts = { expected: code, applied: [...code, 'Newer1786000000900'] };
    await refusedAt(
      evaluateBootGates(
        input(healthy(), {
          processName: 'provisioner',
          checkPendingMigrations: async ({ production }) => ({ warnings: assertSchemaCompatible(assessSchemaCompatibility('provisioner', facts, { production }), 'provisioner process') }),
        }),
      ),
      'schema-compatibility',
      /AHEAD of this code by 1 migration/,
    );
    const api = await evaluateBootGates(
      input(healthy(), {
        checkPendingMigrations: async ({ production }) => ({ warnings: assertSchemaCompatible(assessSchemaCompatibility('api', facts, { production }), 'api process') }),
      }),
    );
    expect(api.warnings.join()).toMatch(/AHEAD of this code by 1 migration/);
  });

  it('cliCommandFromArgv returns the first non-option argument after the script', () => {
    expect(cliCommandFromArgv(['node', 'main.js', 'bootstrap-admin', '--x'])).toBe('bootstrap-admin');
    expect(cliCommandFromArgv(['node', 'main.js', '--help'])).toBeUndefined();
  });
});

describe('gate 1, CREATEROLE after the schema bootstrap (owner decisions 2026-11-18, incl. M1 the 24 h grace period)', () => {
  const prodDb = (facts: Record<string, unknown>) =>
    healthy({ markerPresent: true, markerRows: [{ environment: 'production', deployment_id: PROD_ID, bound_database: 'crewflow', bound_hosts: [GATE_HOST] }] }, { ssl: true, ...facts });

  it('BOOT_FACTS_SQL reads the login CREATEROLE, matches its COMMENT against the mark regex, and compares the expiry with the SERVER clock', () => {
    expect(BOOT_FACTS_SQL).toContain('s.rolcreaterole FROM pg_catalog.pg_roles s WHERE s.rolname = session_user) AS login_createrole');
    const comment = "(SELECT pg_catalog.shobj_description(s.oid, 'pg_authid') FROM pg_catalog.pg_roles s WHERE s.rolname = session_user)";
    expect(BOOT_FACTS_SQL).toContain(`COALESCE(${comment} OPERATOR(pg_catalog.~) '${OWNER_CREATEROLE_MARK_SQL_RE}', false) AS login_createrole_pending`);
    expect(BOOT_FACTS_SQL).toContain(`pg_catalog.split_part(${comment}, ':', 3)::bigint <= pg_catalog.date_part('epoch', pg_catalog.now())::bigint`);
    expect(BOOT_FACTS_SQL).toContain('AS login_createrole_mark_expired');
    expect(OWNER_CREATEROLE_MARK_SQL_RE).toBe(`^${OWNER_CREATEROLE_MARK_PREFIX}[0-9]{1,12}$`);
    for (const constant of [OWNER_CREATEROLE_MARK_PREFIX, OWNER_CREATEROLE_MARK_SQL_RE]) expect(constant).not.toMatch(/['\\]/); // interpolated into SQL text
    expect(
      parseBootFacts({ who: 'crewflow_owner', login: 'crewflow_owner', login_createrole: true, login_createrole_pending: true, login_createrole_mark_expired: true }),
    ).toMatchObject({ loginCreateRole: true, loginCreateRolePending: true, loginCreateRoleMarkExpired: true });
    // Fail closed on a missing column: absent = not CREATEROLE, not marked, not expired (a valid mark is never invented).
    expect(parseBootFacts({ who: 'crewflow_owner', login: 'crewflow_owner' })).toMatchObject({
      loginCreateRole: false,
      loginCreateRolePending: false,
      loginCreateRoleMarkExpired: false,
    });
    // Only a real boolean counts (a string 'true' is not an expired mark, so it can never turn a refusal into a warning).
    expect(parseBootFacts({ who: 'crewflow_owner', login: 'crewflow_owner', login_createrole_mark_expired: 'true' }).loginCreateRoleMarkExpired).toBe(false);
  });

  const facts = (loginCreateRole: boolean, loginCreateRolePending: boolean, loginCreateRoleMarkExpired = false) => ({
    who: 'crewflow_owner',
    loginCreateRole,
    loginCreateRolePending,
    loginCreateRoleMarkExpired,
  });
  const refusalOf = (f: ReturnType<typeof facts>, production = true): DatabaseBootGateError => {
    try {
      assertCreateRoleGate(f, production, 'api process');
    } catch (error) {
      if (error instanceof DatabaseBootGateError) return error;
      throw error;
    }
    throw new Error('expected a refusal');
  };

  it('assertCreateRoleGate (pure), production: UNMARKED CREATEROLE -> refused, naming the two statements', () => {
    const e = refusalOf(facts(true, false));
    expect(e.gate).toBe('role');
    expect(e.message).toMatch(/the api process login "crewflow_owner" has CREATEROLE after the schema bootstrap, and no admin marked it/);
    expect(e.message).toContain('ALTER ROLE crewflow_owner NOCREATEROLE; COMMENT ON ROLE crewflow_owner IS NULL;');
  });

  it('assertCreateRoleGate (pure), production: a marked CREATEROLE whose mark has EXPIRED -> refused with the NOCREATEROLE + COMMENT ... IS NULL text', () => {
    const e = refusalOf(facts(true, true, true));
    expect(e.gate).toBe('role');
    expect(e.message).toMatch(/still has CREATEROLE and its grace period \(the admin's mark\) has expired/);
    expect(e.message).toContain('ALTER ROLE crewflow_owner NOCREATEROLE; COMMENT ON ROLE crewflow_owner IS NULL;');
  });

  it('assertCreateRoleGate (pure): an unexpired mark -> exactly one warning; NOCREATEROLE (marked or not, expired or not) -> nothing; outside production -> nothing', () => {
    const warnings = assertCreateRoleGate(facts(true, true, false), true, 'worker process');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/still has CREATEROLE, marked by an admin for the schema bootstrap; db-harden removes it/);
    expect(warnings[0]).toContain('ALTER ROLE crewflow_owner NOCREATEROLE; COMMENT ON ROLE crewflow_owner IS NULL;');
    for (const f of [facts(false, false), facts(false, true), facts(false, true, true)]) expect(assertCreateRoleGate(f, true, 'api process')).toEqual([]);
    for (const f of [facts(true, false), facts(true, true, true), facts(true, true)]) expect(assertCreateRoleGate(f, false, 'api process')).toEqual([]);
  });

  it.each([
    ['api', undefined],
    ['worker', undefined],
    ['cli', 'bootstrap-admin'],
  ] as const)('production %s: an unmarked CREATEROLE crewflow_owner is REFUSED at gate 1', async (processName, cliCommand) => {
    const env = processName === 'cli' ? { ...PROD_ENV, DB_TARGET: 'production', ALLOW_PRODUCTION_DB_COMMANDS: 'true' } : PROD_ENV;
    await refusedAt(
      evaluateBootGates(input(prodDb({ login_createrole: true, login_createrole_pending: false }), { processName, cliCommand, env })),
      'role',
      /has CREATEROLE after the schema bootstrap, and no admin marked it/,
    );
  });

  describe('perf step 7: the CREATEROLE refusal on Neon names Neon\'s SQL Editor and the same two statements, one per line', () => {
    const NEON = 'ep-cool-darkness-123456.eu-west-2.aws.neon.tech';
    const TWO_LINES = "run these two lines in Neon's SQL Editor (as neondb_owner), then start again:\nALTER ROLE crewflow_owner NOCREATEROLE;\nCOMMENT ON ROLE crewflow_owner IS NULL;";
    const refusedOnHost = (f: ReturnType<typeof facts>, host: string | undefined): DatabaseBootGateError => {
      try {
        assertCreateRoleGate(f, true, 'api process', host);
      } catch (error) {
        if (error instanceof DatabaseBootGateError) return error;
        throw error;
      }
      throw new Error('expected a refusal');
    };

    it('neonSqlEditorLines: exactly the two statements the gate already names (no new SQL)', () => {
      expect(neonSqlEditorLines(OWNER_LOGIN)).toBe(TWO_LINES);
      const [, first, second] = neonSqlEditorLines(OWNER_LOGIN).split('\n');
      const generic = refusalOf(facts(true, true, true)).message;
      expect(generic).toContain(`${first} ${second}`); // the same text the non-Neon refusal already carries
    });

    it('a Neon host (any case, pooled or direct, trailing dot): both refusals and the warning end with the two lines', () => {
      for (const host of [NEON, NEON.toUpperCase(), 'ep-cool-darkness-123456-pooler.eu-west-2.aws.neon.tech', `${NEON}.`]) {
        expect(isNeonHost(host)).toBe(true);
        for (const f of [facts(true, false), facts(true, true, true)]) {
          const e = refusedOnHost(f, host);
          expect(e.gate).toBe('role');
          expect(e.message.endsWith(`\n${TWO_LINES}`)).toBe(true);
        }
        expect(assertCreateRoleGate(facts(true, true, false), true, 'worker process', host)[0]!.endsWith(`\n${TWO_LINES}`)).toBe(true);
      }
    });

    it('DENIAL stays a denial: a Neon host changes only the text, never the decision (still refused; outside production still silent)', () => {
      expect(() => assertCreateRoleGate(facts(true, false), true, 'api process', NEON)).toThrow(DatabaseBootGateError);
      expect(() => assertCreateRoleGate(facts(true, true, true), true, 'api process', NEON)).toThrow(DatabaseBootGateError);
      expect(assertCreateRoleGate(facts(false, false), true, 'api process', NEON)).toEqual([]);
      expect(assertCreateRoleGate(facts(true, false), false, 'api process', NEON)).toEqual([]);
    });

    it('any other host (or none): no Neon text, the message is exactly as before', () => {
      for (const host of [undefined, '', 'db', '127.0.0.1', 'neon.tech.example.com', 'evil-neon.tech', 'db.example.com', 'x.neon.tech.evil.com']) {
        expect(isNeonHost(host)).toBe(false);
        expect(refusedOnHost(facts(true, false), host).message).toBe(refusalOf(facts(true, false)).message);
        expect(refusedOnHost(facts(true, false), host).message).not.toMatch(/Neon|neondb_owner|\n/);
      }
    });

    it('evaluateBootGates passes the gate connection host: a production API on Neon is refused at gate 1 with the two lines', async () => {
      await refusedAt(
        evaluateBootGates(input(prodDb({ login_createrole: true, login_createrole_pending: true, login_createrole_mark_expired: true }), { env: PROD_ENV, connectionHost: NEON })),
        'role',
        /grace period \(the admin's mark\) has expired[\s\S]*\nrun these two lines in Neon's SQL Editor \(as neondb_owner\), then start again:\nALTER ROLE crewflow_owner NOCREATEROLE;\nCOMMENT ON ROLE crewflow_owner IS NULL;$/,
      );
    });
  });

  it.each(['api', 'worker'] as const)('production %s: an EXPIRED mark is REFUSED at gate 1 (the Worker gets the same rule as the API)', async (processName) => {
    await refusedAt(
      evaluateBootGates(input(prodDb({ login_createrole: true, login_createrole_pending: true, login_createrole_mark_expired: true }), { processName, env: PROD_ENV })),
      'role',
      /grace period \(the admin's mark\) has expired/,
    );
  });

  it('production: an unexpired mark (the first start) passes with exactly one warning; a NOCREATEROLE login with none', async () => {
    const marked = await evaluateBootGates(input(prodDb({ login_createrole: true, login_createrole_pending: true, login_createrole_mark_expired: false }), { env: PROD_ENV, clientTls: VERIFIED_TLS }));
    expect(marked.warnings).toEqual([expect.stringMatching(/still has CREATEROLE, marked by an admin/)]);
    const hardened = await evaluateBootGates(input(prodDb({ login_createrole: false, login_createrole_pending: false }), { env: PROD_ENV, clientTls: VERIFIED_TLS }));
    expect(hardened.warnings).toEqual([]);
  });

  it('outside production a CREATEROLE crewflow_owner (unmarked or expired) is neither refused nor reported (the existing warning count is unchanged)', async () => {
    for (const f of [{ login_createrole: true }, { login_createrole: true, login_createrole_pending: true, login_createrole_mark_expired: true }]) {
      const report = await evaluateBootGates(input(healthy({}, f)));
      expect(report.warnings).toHaveLength(1);
      expect(report.warnings.join(' ')).not.toMatch(/CREATEROLE/);
    }
  });
});

describe('database boot gates: bounded retry when the database is unreachable', () => {
  const unreachable = () => Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });

  it('classifies only "not reachable (yet)" errors as retryable', () => {
    expect(isDatabaseUnreachable(unreachable())).toBe(true);
    expect(isDatabaseUnreachable(Object.assign(new Error('starting up'), { code: '57P03' }))).toBe(true);
    expect(isDatabaseUnreachable(new Error('Connection terminated unexpectedly'))).toBe(true);
    expect(isDatabaseUnreachable({ driverError: unreachable() })).toBe(true);
    expect(isDatabaseUnreachable(Object.assign(new Error('password authentication failed'), { code: '28P01' }))).toBe(false);
    expect(isDatabaseUnreachable(Object.assign(new Error('database does not exist'), { code: '3D000' }))).toBe(false);
    expect(isDatabaseUnreachable(new DatabaseBootGateError('role', 'x'))).toBe(false);
  });

  it('retries with exponential backoff capped at maxDelayMs, then fails with an actionable connect refusal', async () => {
    const delays: number[] = [];
    let calls = 0;
    await refusedAt(
      withDatabaseRetry(
        'api process',
        async () => {
          calls += 1;
          throw unreachable();
        },
        { attempts: 5, baseDelayMs: 100, maxDelayMs: 300, sleep: async (ms) => void delays.push(ms), log: () => undefined },
      ),
      'connect',
      /stayed unreachable for the api process after 5 attempt\(s\) \(last driver code ECONNREFUSED\)/,
    );
    expect(calls).toBe(5);
    expect(delays).toEqual([100, 200, 300, 300]);
  });

  it('idle-quiet D: the exhausted connect refusal carries the last driver code (same name and gate for every other caller)', async () => {
    const error = await withDatabaseRetry(
      'worker process',
      async () => {
        throw unreachable();
      },
      { attempts: 1, sleep: async () => undefined, log: () => undefined },
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DatabaseUnreachableBootGateError);
    expect(error).toBeInstanceOf(DatabaseBootGateError);
    expect(error).toMatchObject({ name: 'DatabaseBootGateError', gate: 'connect', driverCode: 'ECONNREFUSED' });
    // Every other gate decision has no driver code, so the Worker's start-up never retries one.
    expect(new DatabaseBootGateError('semantic-posture', 'x')).not.toHaveProperty('driverCode');
  });

  it('succeeds once the database comes up; a gate refusal is never retried', async () => {
    let calls = 0;
    const value = await withDatabaseRetry('w', async () => {
      calls += 1;
      if (calls < 3) throw unreachable();
      return 'ok';
    }, { sleep: async () => undefined, log: () => undefined });
    expect(value).toBe('ok');
    expect(calls).toBe(3);

    let gateCalls = 0;
    await refusedAt(
      withDatabaseRetry('w', async () => {
        gateCalls += 1;
        throw new DatabaseBootGateError('role', 'wrong login');
      }, { sleep: async () => undefined, log: () => undefined }),
      'role',
      /wrong login/,
    );
    expect(gateCalls).toBe(1);
  });
});
