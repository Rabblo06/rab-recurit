/**
 * Part C4 (owner decision 2026-12-11): workspace schemas are built ONLY on the server, in the request that creates the
 * workspace (POST /rest/v1/manager-workspaces → core.provision_workspace). The Worker no longer builds or retries one.
 * So the server path must build the SAME structure level the code expects, with nothing left for a background builder.
 *
 *   SL-1  the installed core.provision_workspace(uuid) stamps the code's structure level (module_version) and checks the
 *         declared v2 fingerprint of that level for this PostgreSQL major: never a lower level than the code.
 *   SL-2  one workspace created through the REAL application (a CEO's POST, AppModule, HTTP, real PostgreSQL with RLS) is
 *         READY in that same request, its registry row is at the code's structure level with a clean fingerprint check
 *         (drift OK, expected = observed), its v2 fingerprint equals the declared one, and its workspace ledger holds the
 *         20 frozen modules. The TypeScript builder (provisionWorkspaceSchema) targets the same level by construction:
 *         codeWorkspaceStructureLevel() (workspace-structure-level.ts) after LATEST_WORKSPACE_MODULE_VERSION modules.
 *   SL-3  the database is HWS-only: the 0.7.0 cutover sentinel is set and the fresh install recorded 0.7.0_HwsCutover as
 *         completed, with no manual step (CI builds this database with migrate on start, twenty-mode-check ci-db).
 */
import 'reflect-metadata';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { AppModule } from '../../app.module';
import { PasswordHashingService } from '../../engine/core-modules/auth/services/password-hashing.service';
import { TenantContextService } from '../../engine/core-modules/tenant/tenant-context.service';
import { codeWorkspaceStructureLevel, declaredFingerprint } from '../../engine/core-modules/upgrade/workspace-structure-level';
import { LATEST_WORKSPACE_MODULE_VERSION } from '../../database/typeorm/workspace-schema/workspace-schema-modules';
import { integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';
import { applyGlobalValidationPipe } from '../../engine/utils/global-validation-pipe';
import { createAdminDataSource } from '../integration/helpers/admin-datasource';
import { TestIdentityFactory } from '../integration/helpers/test-identities';
import { b1 } from './ledger-contract';

jest.setTimeout(300_000);

const RUN = integrationTestDatabaseReady() && b1() !== null;
const describeIfB1 = RUN ? describe : describe.skip;

describeIfB1('C4: the server path builds a new workspace at the code structure level (no Worker builder)', () => {
  let app: INestApplication;
  let admin: DataSource;
  let factory: TestIdentityFactory;
  const http = () => request(app.getHttpServer());
  const level = codeWorkspaceStructureLevel();

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = applyGlobalValidationPipe(moduleRef.createNestApplication());
    await app.init();
    admin = createAdminDataSource();
    await admin.initialize();
    factory = new TestIdentityFactory({
      app,
      dataSource: moduleRef.get(DataSource),
      adminDataSource: admin,
      tenantContext: moduleRef.get(TenantContextService),
      passwordHashing: moduleRef.get(PasswordHashingService),
    });
  });

  afterAll(async () => {
    await app?.close();
    await admin?.destroy();
  });

  const major = async (): Promise<16 | 17 | 18> => {
    const [{ v }] = (await admin.query('SELECT current_setting(\'server_version_num\')::int / 10000 AS v')) as { v: number }[];
    if (v !== 16 && v !== 17 && v !== 18) throw new Error(`unsupported PostgreSQL major ${v}`);
    return v;
  };

  it('SL-1 core.provision_workspace stamps the code structure level and checks its declared fingerprint', async () => {
    expect(level).toBeGreaterThan(LATEST_WORKSPACE_MODULE_VERSION);
    const [{ src }] = (await admin.query(
      `SELECT p.prosrc AS src FROM pg_catalog.pg_proc p WHERE p.oid = 'core.provision_workspace(uuid)'::pg_catalog.regprocedure`,
    )) as { src: string }[];
    const stamped = [...src.matchAll(/SET module_version = (\d+)/g)].map((m) => Number(m[1]));
    expect(stamped).toEqual([level]);
    const declared = declaredFingerprint(level, await major());
    expect(declared).toMatch(/^[0-9a-f]{64}$/);
    expect(src).toContain(`IS DISTINCT FROM '${declared}'`);
    expect(src).toContain(`for structure level ${level}'`);
  });

  it('SL-2 a CEO POST builds the workspace READY in the request, at the code level, with a clean fingerprint check', async () => {
    const org = await factory.createOrganisation('c4-server-path-level');
    const ceo = await factory.createInternalManager(org, { type: 'ceo' as never, workspace: false });
    const token = await factory.loginByEmail(ceo.email);
    const res = await http()
      .post('/rest/v1/manager-workspaces')
      .set('Authorization', `Bearer ${token}`)
      .send({ name: 'C4 server path level', subdomain: `c4sl-${randomUUID().slice(0, 8)}` });
    expect(res.status).toBe(201);
    expect(res.body.schemaStatus).toBe('READY');
    const ws = res.body.id as string;

    const [reg] = (await admin.query(
      `SELECT r.status, r.module_version, r.drift_status, r.expected_fingerprint, r.observed_fingerprint,
              r.fingerprint_checked_at IS NOT NULL AS checked, w.schema_status
         FROM core.workspace_schema_registry r JOIN core.manager_workspace w ON w.id = r.workspace_id
        WHERE r.workspace_id = $1`,
      [ws],
    )) as Array<Record<string, unknown>>;
    expect(reg).toMatchObject({ status: 'READY', module_version: level, drift_status: 'OK', checked: true, schema_status: 'READY' });
    expect(reg!.expected_fingerprint).toEqual(reg!.observed_fingerprint);

    const [{ v2 }] = (await admin.query('SELECT core.workspace_schema_fingerprint_v2($1) AS v2', [ws])) as { v2: string }[];
    expect(v2).toBe(declaredFingerprint(level, await major()));

    const modules = (await admin.query(
      `SELECT version FROM core.workspace_schema_migration WHERE workspace_id = $1 AND status = 'APPLIED' ORDER BY version`,
      [ws],
    )) as { version: number }[];
    expect(modules.map((m) => m.version)).toEqual(Array.from({ length: LATEST_WORKSPACE_MODULE_VERSION }, (_, i) => i + 1));
    // Non-secret evidence line (levels and a public structure hash only), for the PR's parity record.
    // eslint-disable-next-line no-console
    console.log(
      `[c4-server-path-level] code level=${level} registry module_version=${String(reg!.module_version)} drift=${String(reg!.drift_status)} ` +
        `expected=observed:${String(reg!.expected_fingerprint === reg!.observed_fingerprint)} v2=${v2} modules=${modules.length}`,
    );
  });

  it('SL-3 the database is HWS-only with no manual step: cutover sentinel set, 0.7.0_HwsCutover recorded completed', async () => {
    const [{ n }] = (await admin.query('SELECT count(*)::int AS n FROM core.hws_cutover_activation')) as { n: number }[];
    expect(n).toBe(1);
    const cutover = (await admin.query(
      `SELECT status FROM core.upgrade_migration WHERE workspace_id IS NULL AND name LIKE '0.7.0\\_HwsCutover\\_%'`,
    )) as { status: string }[];
    expect(cutover.map((r) => r.status)).toEqual(['completed']);
  });
});
