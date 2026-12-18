/**
 * seed-approver.ts: the payroll approver for the k6 write scenarios. Owner decision 5 (payroll maker-checker): the console
 * agency's CEO prepares payroll and does not hold payroll.approve; a SECOND Internal Manager of the same workspace approves.
 * The live e2e fixture (live/seed-live-e2e.ts) creates no such person in the console agency, so the harness adds one with the
 * repository's own test identity factory (TestIdentityFactory.createWorkspaceCoManager, production permissions of the
 * canonical `manager` role): no role, permission or rule is invented here.
 *
 *   NODE_ENV=test TEST_DATABASE_URL=... TEST_DATABASE_ADMIN_URL=... K6_APPROVER_OUT=<file> E2E_SEED_EMAIL=<console CEO> \
 *     node node_modules/ts-node/dist/bin.js --transpile-only -P packages/rab-server/tsconfig.spec.json \
 *     packages/rab-e2e-testing/cost/k6/harness/seed-approver.ts
 *
 * Writes {email, password} (the factory's random per-run password) to K6_APPROVER_OUT, mode 600. Same database guard as the
 * fixture seed: NODE_ENV=test and the TEST_DATABASE_* pair, checked again at runtime.
 */
import 'reflect-metadata';
import { writeFileSync } from 'node:fs';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import {
  applyIntegrationTestDatabaseEnv,
  assertSameDatabaseAtRuntime,
} from '../../../../rab-server/src/database/typeorm/core/test-database-guard';

async function main() {
  const out = process.env.K6_APPROVER_OUT;
  const ceoEmail = process.env.E2E_SEED_EMAIL;
  if (!out || !ceoEmail)
    throw new Error('K6_APPROVER_OUT and E2E_SEED_EMAIL are required');
  const resolved = applyIntegrationTestDatabaseEnv(process.env);
  if (!resolved)
    throw new Error(
      'refusing to seed: NODE_ENV must be "test" with the TEST_DATABASE_URL / TEST_DATABASE_ADMIN_URL pair',
    );
  await assertSameDatabaseAtRuntime(resolved);

  const { AppModule } = await import('../../../../rab-server/src/app.module');
  const { PasswordHashingService } =
    await import('../../../../rab-server/src/engine/core-modules/auth/services/password-hashing.service');
  const { TenantContextService } =
    await import('../../../../rab-server/src/engine/core-modules/tenant/tenant-context.service');
  const { createAdminDataSource } =
    await import('../../../../rab-server/src/__tests__/integration/helpers/admin-datasource');
  const { TestIdentityFactory } =
    await import('../../../../rab-server/src/__tests__/integration/helpers/test-identities');

  const moduleRef = await Test.createTestingModule({
    imports: [AppModule],
  }).compile();
  const app: INestApplication = moduleRef.createNestApplication();
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );
  await app.init();
  const owner = createAdminDataSource();
  await owner.initialize();
  try {
    const rows = await owner.query(
      `SELECT mp.organisation_id, mp.workspace_id FROM core."user" u JOIN core.manager_profile mp ON mp.user_id = u.id WHERE lower(u.email) = lower($1)`,
      [ceoEmail],
    );
    if (rows.length !== 1 || !rows[0].workspace_id)
      throw new Error('the console CEO has no single workspace');
    const factory = new TestIdentityFactory({
      app,
      dataSource: moduleRef.get(DataSource),
      adminDataSource: owner,
      tenantContext: moduleRef.get(TenantContextService),
      passwordHashing: moduleRef.get(PasswordHashingService),
    });
    const approver = await factory.createWorkspaceCoManager(
      { id: rows[0].organisation_id },
      { workspaceId: rows[0].workspace_id },
      { permissions: 'production', label: 'k6-payroll-approver' },
    );
    writeFileSync(
      out,
      JSON.stringify({ email: approver.email, password: approver.password }),
      { mode: 0o600 },
    );
    // eslint-disable-next-line no-console
    console.log(
      '[k6-approver] second Internal Manager created in the console workspace (no password printed)',
    );
  } finally {
    await owner.destroy();
    await app.close();
  }
}

main().then(
  () => process.exit(0),
  (error) => {
    // eslint-disable-next-line no-console
    console.error(
      '[k6-approver] failed:',
      error instanceof Error ? error.message : error,
    );
    process.exit(1);
  },
);
