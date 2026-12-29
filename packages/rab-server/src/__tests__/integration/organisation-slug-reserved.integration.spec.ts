import 'reflect-metadata';
import { Client } from 'pg';

import { integrationTestDatabase, integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';
import { OrganisationSlugReserved1786724530000 } from '../../database/typeorm/core/migrations/1786724530000-OrganisationSlugReserved';
import { HostLabelCitextCompare1786724560000 } from '../../database/typeorm/core/migrations/1786724560000-HostLabelCitextCompare';
import { ORGANISATION_SLUG_TAKEN_SIGNATURE_SQL } from '../../database/typeorm/core/organisation-slug-reserved-sql';
import { OrganisationOnboardingService } from '../../modules/manager/services/organisation-onboarding.service';
import { SeededWorkspace, seedWorkspace } from './helpers/workspace-fixtures';

/**
 * BUG-016 (OrganisationSlugReserved1786724530000, SQL-REVIEW §97 B, owner H39 B): `core.organisation_slug_taken` refuses
 * reserved host labels, so nobody can claim `api`, `www`, `platform` or a reserved-prefix label as an organisation slug.
 * Abuse cases (CLAUDE.md testing floor):
 *  - every reserved form (exact row, `..--` / `api-` / `www-` / `crewflow-` prefix, the slugify fallback `organisation`,
 *    NULL and '') reads as taken, for a caller with no organisation AND for an organisation passing its own id (no
 *    exemption), as the runtime login and as the schema role crewflow_app;
 *  - free and already-colliding slugs behave exactly as before;
 *  - onboarding never loops on a prefix-reserved name (`org-` fallback) and an exact reserved name gets `-2`;
 *  - the migration keeps owner / DEFINER / search_path / ACL, round-trips, and refuses without rab_secure_owner authority.
 * No new table, so no RLS zero-rows case here.
 */
jest.setTimeout(120_000);

const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;
const NIL = '00000000-0000-0000-0000-000000000000';
const RESERVED = ['platform', 'api', 'www', 'organisation', 'api-foo', 'xn--abc', 'crewflow-x', null, ''] as const;

describeIfDb('BUG-016: organisation_slug_taken refuses reserved host labels', () => {
  const sfx = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  let admin: Client;
  let app: Client;
  let own: SeededWorkspace;
  let other: SeededWorkspace;

  const taken = async (c: Client, slug: string | null, exclude: string): Promise<boolean> =>
    (await c.query('SELECT core.organisation_slug_taken($1, $2) AS t', [slug, exclude])).rows[0].t as boolean;
  const signature = async (): Promise<string> => (await admin.query(ORGANISATION_SLUG_TAKEN_SIGNATURE_SQL)).rows[0].sig as string;
  /** A QueryRunner over the admin client, inside the caller's transaction (TypeORM runs this migration in one). */
  const runner = (c: Client) => ({ isTransactionActive: true, query: async (sql: string, params?: unknown[]) => (await c.query(sql, params)).rows });
  /** OrganisationOnboardingService's slug resolution against the real function, as the runtime login. */
  const resolveUniqueSlug = (name: string): Promise<string> => {
    const service = Object.create(OrganisationOnboardingService.prototype) as { dataSource: unknown; resolveUniqueSlug(n: string): Promise<string> };
    service.dataSource = { query: async (sql: string, params: unknown[]) => (await app.query(sql, params)).rows };
    return service.resolveUniqueSlug(name);
  };

  beforeAll(async () => {
    const db = integrationTestDatabase();
    admin = new Client({ connectionString: db.adminUrl });
    await admin.connect();
    app = new Client({ connectionString: db.appUrl });
    await app.connect();
    own = await seedWorkspace(admin, `b016-own-${sfx}`);
    other = await seedWorkspace(admin, `b016-other-${sfx}`);
  });

  afterAll(async () => {
    await admin?.query('ROLLBACK').catch(() => undefined);
    await app?.end().catch(() => undefined);
    await admin?.end().catch(() => undefined);
  });

  it.each(RESERVED.map((s) => [String(s)]))('reserved %s is taken for a caller with no organisation and for an organisation passing its own id (no exemption)', async (label) => {
    const slug = label === 'null' ? null : label;
    expect(await taken(app, slug, NIL)).toBe(true);
    expect(await taken(app, slug, own.org)).toBe(true);
  });

  it('the schema role crewflow_app gets the same answer (EXECUTE kept; rolled back)', async () => {
    await admin.query('BEGIN');
    try {
      await admin.query('SET LOCAL ROLE crewflow_app');
      for (const slug of RESERVED) expect(await taken(admin, slug, NIL)).toBe(true);
      expect(await taken(admin, `b016-free-${sfx}`, NIL)).toBe(false);
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  it('control: a free unreserved slug is available, and the existing collision rules are unchanged', async () => {
    expect(await taken(app, `b016-free-${sfx}`, NIL)).toBe(false);
    // Another organisation's slug (and its workspace subdomain) is taken; an organisation's own slug is not taken for itself.
    expect(await taken(app, other.label, NIL)).toBe(true);
    expect(await taken(app, other.label, own.org)).toBe(true);
    expect(await taken(app, own.label, own.org)).toBe(false);
    // Case-insensitive, as before (citext): the reserved check lowercases too.
    expect(await taken(app, 'API', NIL)).toBe(true);
    expect(await taken(app, 'Platform', own.org)).toBe(true);
  });

  it('onboarding: a prefix-reserved name gets the org- fallback and returns (never loops); an exact reserved name gets -2', async () => {
    const started = Date.now();
    await expect(resolveUniqueSlug(`API Team ${sfx}`)).resolves.toBe(`org-api-team-${sfx}`);
    await expect(resolveUniqueSlug(`WWW Cafe ${sfx}`)).resolves.toBe(`org-www-cafe-${sfx}`);
    await expect(resolveUniqueSlug(`Crewflow Partners ${sfx}`)).resolves.toBe(`org-crewflow-partners-${sfx}`);
    // A name that is exactly a prefix stem: `api` is reserved and so is every `api-N`, so it gets the org- prefix too
    // (`org-api`, or the next free `org-api-N` if another suite holds it), never a 409 after 50 round trips.
    await expect(resolveUniqueSlug('API')).resolves.toMatch(/^org-api(-\d+)?$/);
    await expect(resolveUniqueSlug('WWW')).resolves.toMatch(/^org-www(-\d+)?$/);
    await expect(resolveUniqueSlug('Crewflow')).resolves.toMatch(/^org-crewflow(-\d+)?$/);
    expect(Date.now() - started).toBeLessThan(30_000);
    // `demo` is reserved as an exact label only; `demo-2` is free unless another suite took it.
    if (!(await taken(app, 'demo-2', NIL))) await expect(resolveUniqueSlug('Demo')).resolves.toBe('demo-2');
    // A name with no letters or digits falls back to `organisation`, which is reserved: it gets the next free suffix.
    await expect(resolveUniqueSlug('!!!')).resolves.toMatch(/^organisation-\d+$/);
    // An unreserved free name keeps its slug.
    await expect(resolveUniqueSlug(`Bright Events ${sfx}`)).resolves.toBe(`bright-events-${sfx}`);
  });

  it('the migration keeps owner, DEFINER, search_path and ACL, and down() / up() round-trip the body (rolled back)', async () => {
    const before = await signature();
    expect(before).toBe('rab_secure_owner|definer=true|search_path=pg_catalog, core, pg_temp|crewflow:EXECUTE,crewflow_app:EXECUTE,rab_secure_owner:EXECUTE');
    const migration = new OrganisationSlugReserved1786724530000();
    await admin.query('BEGIN');
    try {
      await migration.down(runner(admin) as never);
      expect(await signature()).toBe(before);
      // The pre-BUG-016 body: a reserved label with no collision reads as free again (the regression this fixes).
      expect(await taken(admin, 'api', NIL)).toBe(false);
      await migration.up(runner(admin) as never);
      expect(await signature()).toBe(before);
      expect(await taken(admin, 'api', NIL)).toBe(true);
    } finally {
      await admin.query('ROLLBACK');
    }
    expect(await taken(app, 'api', NIL)).toBe(true);
  });

  it('re-running up() on the state it deployed is a no-op (same body, same signature)', async () => {
    const body = async () => (await admin.query(`SELECT md5(prosrc) AS h FROM pg_proc WHERE oid = to_regprocedure('core.organisation_slug_taken(citext,uuid)')`)).rows[0].h as string;
    await admin.query('BEGIN');
    try {
      // BUG-039 (HostLabelCitextCompare1786724560000) replaces this body after it; step back to the state this migration left.
      await new HostLabelCitextCompare1786724560000().down(runner(admin) as never);
      const [sig, hash] = [await signature(), await body()];
      await new OrganisationSlugReserved1786724530000().up(runner(admin) as never);
      expect(await signature()).toBe(sig);
      expect(await body()).toBe(hash);
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  it('refuses to run without rab_secure_owner authority (the runtime schema role), before any DDL', async () => {
    await admin.query('BEGIN');
    try {
      await admin.query('SET LOCAL ROLE crewflow_app');
      await expect(new OrganisationSlugReserved1786724530000().up(runner(admin) as never)).rejects.toThrow(/must run as the bootstrap identity/);
    } finally {
      await admin.query('ROLLBACK');
    }
    expect(await taken(app, 'api', NIL)).toBe(true);
  });
});
