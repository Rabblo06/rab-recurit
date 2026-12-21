/**
 * Phase B P8 / E6 — migrations ProvisionWorkspaceGuards1786721210000 (owner decision B: gates 3, 4, 8) and
 * ProvisioningHealth1786721220000 (owner decision C: the counts-only health definer ONLY, gates 10 and 14; the status-only
 * drift wrapper is deferred as an HWS prerequisite and must NOT exist). Runs on the harness-built database (both migrations
 * applied by the restricted migrator), like every other integration suite. It FAILS LOUDLY — never skips — when either
 * migration is missing (first test).
 *
 * Owner requirements proven here: the COMPLETE real owner workflow (invite Initial Manager -> real activation endpoint ->
 * first owner login -> GET /manager-workspaces/me -> POST /manager-workspaces -> READY) with the owner's core."user".status
 * read at the moment provisioning starts; a suspended organisation and a non-active account are refused at the service and
 * in the function; a platform administrator gets no exemption (the route guard lets them through a suspended organisation,
 * the service and the function still refuse); the worker provisioner's lock keyspace is shared.
 * Real HTTP where the behaviour is the API's; direct SQL as crewflow_app (the runtime role) where it is the function's own;
 * failure injection and catalog reads only through the disposable cluster's superuser connection.
 */
import 'reflect-metadata';
import { ForbiddenException, INestApplication, NotFoundException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { ManagerType } from '@rab/shared';

import { AppModule } from '../../app.module';
import { ProvisionWorkspaceGuards1786721210000 } from '../../database/typeorm/core/migrations/1786721210000-ProvisionWorkspaceGuards';
import { ProvisioningHealth1786721220000 } from '../../database/typeorm/core/migrations/1786721220000-ProvisioningHealth';
import { PROVISION_WORKSPACE_STATE_SQL, provisionWorkspaceFunctionV3Sql } from '../../database/typeorm/core/provision-workspace-guards-sql';
import { STAFF_PROFILE_MEMBER_SELECT } from '../../engine/core-modules/upgrade/upgrade-commands/0-6/staff-profile-member-select';
import { composeServerPathTemplateLevel21, provisionWorkspaceFunctionLevelSql } from '../../database/typeorm/workspace-schema/structure-level-21';
import { composeServerPathTemplateLevel22 } from '../../database/typeorm/workspace-schema/structure-level-22';
import { WORKSPACE_CORE_FK_REMOVAL } from '../../engine/core-modules/upgrade/upgrade-commands/0-6/workspace-core-fk-removal';
import { composeServerPathTemplateLevel23 } from '../../database/typeorm/workspace-schema/structure-level-23';
import { STAFF_PROFILE_WORKSPACE_REQUIRED_VALIDATE } from '../../engine/core-modules/upgrade/upgrade-commands/0-7/staff-profile-workspace-required-validate';
import { composeServerPathTemplateLevel24 } from '../../database/typeorm/workspace-schema/structure-level-24';
import { STAFF_PROFILE_SHIFT_TEAM_MULTI_ROLE } from '../../engine/core-modules/upgrade/upgrade-commands/0-7/staff-profile-shift-team-multi-role';
import { composeServerPathTemplateLevel25 } from '../../database/typeorm/workspace-schema/structure-level-25';
import { composeServerPathTemplateLevel26 } from '../../database/typeorm/workspace-schema/structure-level-26';
import { composeServerPathTemplateLevel27 } from '../../database/typeorm/workspace-schema/structure-level-27';
import { PAYROLL_RUN_TRANSITION_GUARD } from '../../engine/core-modules/upgrade/upgrade-commands/0-7/payroll-run-transition-guard';
import { composeServerPathTemplateLevel28 } from '../../database/typeorm/workspace-schema/structure-level-28';
import { ATTENDANCE_BREAKS_RECEIPTS } from '../../engine/core-modules/upgrade/upgrade-commands/0-8/attendance-breaks-receipts';
import { composeServerPathTemplateLevel29 } from '../../database/typeorm/workspace-schema/structure-level-29';
import { STAFF_WRITE_GUARD } from '../../engine/core-modules/upgrade/upgrade-commands/0-8/staff-write-guard';
import { composeServerPathTemplateLevel30 } from '../../database/typeorm/workspace-schema/structure-level-30';
import { composeServerPathTemplateLevel31 } from '../../database/typeorm/workspace-schema/structure-level-31';
import { VENUE_MANAGER_STAFF_WORKER_SCAN } from '../../engine/core-modules/upgrade/upgrade-commands/0-8/venue-manager-staff-worker-scan';
import { WORKSPACE_SCAN_INDEXES_COMMAND } from '../../engine/core-modules/upgrade/upgrade-commands/0-8/workspace-scan-indexes';
import { ATTENDANCE_CORRECTION_INSERT_ONLY } from '../../engine/core-modules/upgrade/upgrade-commands/0-7/attendance-correction-insert-only';
import { ATTENDANCE_STAFF_SCOPE } from '../../engine/core-modules/upgrade/upgrade-commands/0-7/attendance-staff-scope';
import { EXPECTED_WORKSPACE_FINGERPRINTS, selectWorkspaceFingerprintsForServer, workspaceFingerprintMajor } from '../../database/typeorm/workspace-schema/v1/expected-fingerprints';
import { composeServerPathTemplateV1GrantParity } from '../../database/typeorm/workspace-schema/v1/server-path-template-grant-parity';
import { composeServerPathTemplateV1StatementPointer } from '../../database/typeorm/workspace-schema/v1/server-path-template-statement-pointer';
import { moduleChecksum, modulesThrough } from '../../database/typeorm/workspace-schema/workspace-schema-modules';
import { resolveIntegrationTestDatabase } from '../../database/typeorm/core/test-database-guard';
import { PROVISIONING_HEALTH_EXPECTED_STATE, PROVISIONING_HEALTH_STATE_SQL } from '../../database/typeorm/core/workspace-provisioning-health-sql';
import { PasswordHashingService } from '../../engine/core-modules/auth/services/password-hashing.service';
import { AuthContext } from '../../engine/core-modules/tenant/auth-context.interface';
import { TenantContextService } from '../../engine/core-modules/tenant/tenant-context.service';
import { ThrottlerRedisClientProvider } from '../../engine/core-modules/throttler/throttler-redis-client.provider';
import { WORKER_HEARTBEAT_KEY } from '../../engine/worker-shared/heartbeat.constants';
import { Organisation } from '../../modules/identity/entities';
import { ManagerWorkspaceService } from '../../modules/manager-workspace/services/manager-workspace.service';
import { WorkspaceProvisioningService } from '../../modules/manager-workspace/services/workspace-provisioning.service';
import { createAdminDataSource } from './helpers/admin-datasource';
import { TestIdentity, TestIdentityFactory } from './helpers/test-identities';
import { withServerProvisioningDeferred } from '../../modules/manager-workspace/services/workspace-provisioning-test-seam';
import { applyGlobalValidationPipe } from '../../engine/utils/global-validation-pipe';
import { integrationTestDatabase } from '../../database/typeorm/core/integration-test-database-gate';

const { appUrl } = resolveIntegrationTestDatabase(process.env);

/**
 * The body (the text between `AS $provision$` and the closing `$provision$`, which is what pg_proc.prosrc stores) of
 * core.provision_workspace exactly as an approved migration's up() installs it: the same builder, template, modules
 * 1..N with their checksums, the approved expected fingerprint for N and the migration's own app_version literal.
 *   v19: StatementDispatchPointer1786721320000 (Phase D, owner-approved);
 *   v20: WorkspaceGrantParityGuards1786721430000 (owner-login PAY-1, re-frozen in place 2026-11-04 for PAY-1b): the v19
 *        body plus exactly the module-20 grant-parity statements (and its own literal, checksum and fingerprint).
 */
function approvedProvisionBody(through: 19 | 20 | 21 | 22 | 23 | 24 | 25 | 26 | 27 | 28 | 29 | 30 | 31): string {
  // Backend speed sweep SW-4/5/6, structure level 31, release 0.8.0 (WorkspaceScanIndexes1786724360000; owner-approved with
  // corrections 2026-12-18): the same guarded v3 body over template(30) + the three partial indexes (each created when
  // missing), derived exactly as that migration derives it.
  if (through === 31) {
    const structure = WORKSPACE_SCAN_INDEXES_COMMAND.structure!;
    const fp = structure.fingerprints[workspaceFingerprintMajor()];
    if (!fp) throw new Error('no declared level-31 fingerprint for this PostgreSQL major');
    const sql31 = provisionWorkspaceFunctionLevelSql(composeServerPathTemplateLevel31(), modulesThrough(20).map((m) => ({ id: m.id, version: m.version, checksum: moduleChecksum(m) })), 31, fp, structure.provisionFunctionLiteral!);
    const open31 = 'AS $provision$';
    return sql31.slice(sql31.indexOf(open31) + open31.length, sql31.lastIndexOf('$provision$'));
  }
  // #334 L4, structure level 30, release 0.8.0 (WorkspaceVenueManagerStaffWorkerScan1786724010000; owner-approved policy SQL
  // §72): the same guarded v3 body over template(29) + the worker-only venue_manager_staff policy, derived exactly as that
  // migration derives it.
  if (through === 30) {
    const structure = VENUE_MANAGER_STAFF_WORKER_SCAN.structure!;
    const fp = structure.fingerprints[workspaceFingerprintMajor()];
    if (!fp) throw new Error('no declared level-30 fingerprint for this PostgreSQL major');
    const sql30 = provisionWorkspaceFunctionLevelSql(composeServerPathTemplateLevel30(), modulesThrough(20).map((m) => ({ id: m.id, version: m.version, checksum: moduleChecksum(m) })), 30, fp, structure.provisionFunctionLiteral!);
    const open30 = 'AS $provision$';
    return sql30.slice(sql30.indexOf(open30) + open30.length, sql30.lastIndexOf('$provision$'));
  }
  // ATT-REF-01, structure level 29, release 0.8.0 (WorkspaceStaffWriteGuard1786723620000; NEW SQL, owner review first): the
  // same guarded v3 body over template(28) + the four staff_write_guard triggers, derived exactly as that migration derives it.
  if (through === 29) {
    const structure = STAFF_WRITE_GUARD.structure!;
    const fp = structure.fingerprints[workspaceFingerprintMajor()];
    if (!fp) throw new Error('no declared level-29 fingerprint for this PostgreSQL major');
    const sql29 = provisionWorkspaceFunctionLevelSql(composeServerPathTemplateLevel29(), modulesThrough(20).map((m) => ({ id: m.id, version: m.version, checksum: moduleChecksum(m) })), 29, fp, structure.provisionFunctionLiteral!);
    const open29 = 'AS $provision$';
    return sql29.slice(sql29.indexOf(open29) + open29.length, sql29.lastIndexOf('$provision$'));
  }
  // M4 §13 PR 2, structure level 28, release 0.8.0 (WorkspaceAttendanceBreaksReceipts1786723530000; DRAFT SQL, owner review
  // first): the same guarded v3 body over template(27) + the level-28 statements, derived exactly as that migration derives it.
  if (through === 28) {
    const structure = ATTENDANCE_BREAKS_RECEIPTS.structure!;
    const fp = structure.fingerprints[workspaceFingerprintMajor()];
    if (!fp) throw new Error('no declared level-28 fingerprint for this PostgreSQL major');
    const sql28 = provisionWorkspaceFunctionLevelSql(composeServerPathTemplateLevel28(), modulesThrough(20).map((m) => ({ id: m.id, version: m.version, checksum: moduleChecksum(m) })), 28, fp, structure.provisionFunctionLiteral!);
    const open28 = 'AS $provision$';
    return sql28.slice(sql28.indexOf(open28) + open28.length, sql28.lastIndexOf('$provision$'));
  }
  // Review C-1, structure level 27 (WorkspacePayrollRunTransitionGuard1786723510000; NEW SQL, owner review first): the same
  // guarded v3 body over template(26) + the level-27 payroll_run guard trigger, derived exactly as that migration derives it.
  if (through === 27) {
    const structure = PAYROLL_RUN_TRANSITION_GUARD.structure!;
    const fp = structure.fingerprints[workspaceFingerprintMajor()];
    if (!fp) throw new Error('no declared level-27 fingerprint for this PostgreSQL major');
    const sql27 = provisionWorkspaceFunctionLevelSql(composeServerPathTemplateLevel27(), modulesThrough(20).map((m) => ({ id: m.id, version: m.version, checksum: moduleChecksum(m) })), 27, fp, structure.provisionFunctionLiteral!);
    const open27 = 'AS $provision$';
    return sql27.slice(sql27.indexOf(open27) + open27.length, sql27.lastIndexOf('$provision$'));
  }
  // S11, structure level 26 (WorkspaceAttendanceCorrectionInsertOnly1786722130000; DRAFT SQL, owner review first): the same
  // guarded v3 body over template(25) + the level-26 statements, derived exactly as that migration derives it.
  if (through === 26) {
    const structure = ATTENDANCE_CORRECTION_INSERT_ONLY.structure!;
    const fp = structure.fingerprints[workspaceFingerprintMajor()];
    if (!fp) throw new Error('no declared level-26 fingerprint for this PostgreSQL major');
    const sql26 = provisionWorkspaceFunctionLevelSql(composeServerPathTemplateLevel26(), modulesThrough(20).map((m) => ({ id: m.id, version: m.version, checksum: moduleChecksum(m) })), 26, fp, structure.provisionFunctionLiteral!);
    const open26 = 'AS $provision$';
    return sql26.slice(sql26.indexOf(open26) + open26.length, sql26.lastIndexOf('$provision$'));
  }
  // M4 §11 LOW, structure level 25 (WorkspaceAttendanceStaffScope1786722120000; DRAFT SQL, owner review first): the same guarded v3
  // body over template(24) + the attendance ALTER POLICY, derived exactly as that migration derives it.
  if (through === 25) {
    const structure = ATTENDANCE_STAFF_SCOPE.structure!;
    const fp = structure.fingerprints[workspaceFingerprintMajor()];
    if (!fp) throw new Error('no declared level-25 fingerprint for this PostgreSQL major');
    const sql25 = provisionWorkspaceFunctionLevelSql(composeServerPathTemplateLevel25(), modulesThrough(20).map((m) => ({ id: m.id, version: m.version, checksum: moduleChecksum(m) })), 25, fp, structure.provisionFunctionLiteral!);
    const open25 = 'AS $provision$';
    return sql25.slice(sql25.indexOf(open25) + open25.length, sql25.lastIndexOf('$provision$'));
  }
  // #205 structure level 24 (StaffShiftTeamMultiRole1786721600000; DRAFT SQL, owner review first): the same guarded v3 body
  // over template(23) + the shift-team ALTER POLICY, derived exactly as that migration derives it.
  if (through === 24) {
    const structure = STAFF_PROFILE_SHIFT_TEAM_MULTI_ROLE.structure!;
    const fp = structure.fingerprints[workspaceFingerprintMajor()];
    if (!fp) throw new Error('no declared level-24 fingerprint for this PostgreSQL major');
    const sql24 = provisionWorkspaceFunctionLevelSql(composeServerPathTemplateLevel24(), modulesThrough(20).map((m) => ({ id: m.id, version: m.version, checksum: moduleChecksum(m) })), 24, fp, structure.provisionFunctionLiteral!);
    const open24 = 'AS $provision$';
    return sql24.slice(sql24.indexOf(open24) + open24.length, sql24.lastIndexOf('$provision$'));
  }
  // C3 Q3 structure level 23 (WorkspaceStaffProfileWorkspaceRequiredValidated1786721595000; DRAFT SQL, owner review first): the
  // same guarded v3 body over template(22) + the VALIDATE, derived exactly as that migration derives it.
  if (through === 23) {
    const structure = STAFF_PROFILE_WORKSPACE_REQUIRED_VALIDATE.structure!;
    const fp = structure.fingerprints[workspaceFingerprintMajor()];
    if (!fp) throw new Error('no declared level-23 fingerprint for this PostgreSQL major');
    const sql23 = provisionWorkspaceFunctionLevelSql(composeServerPathTemplateLevel23(), modulesThrough(20).map((m) => ({ id: m.id, version: m.version, checksum: moduleChecksum(m) })), 23, fp, structure.provisionFunctionLiteral!);
    const open23 = 'AS $provision$';
    return sql23.slice(sql23.indexOf(open23) + open23.length, sql23.lastIndexOf('$provision$'));
  }
  // Part D 0a structure level 22 (WorkspaceCoreForeignKeyRemoval1786721530000; SQL pending owner OK): the same guarded v3 body over
  // template(21) + the foreign key removal, derived exactly as that migration derives it.
  if (through === 22) {
    const structure = WORKSPACE_CORE_FK_REMOVAL.structure!;
    const fp = structure.fingerprints[workspaceFingerprintMajor()];
    if (!fp) throw new Error('no declared level-22 fingerprint for this PostgreSQL major');
    const sql22 = provisionWorkspaceFunctionLevelSql(composeServerPathTemplateLevel22(), modulesThrough(20).map((m) => ({ id: m.id, version: m.version, checksum: moduleChecksum(m) })), 22, fp, structure.provisionFunctionLiteral!);
    const open22 = 'AS $provision$';
    return sql22.slice(sql22.indexOf(open22) + open22.length, sql22.lastIndexOf('$provision$'));
  }
  // Part D structure level 21 (WorkspaceStaffMemberSelect1786721480000): the same guarded v3 body over template(20) + level 21,
  // derived exactly as that migration derives it (declared v2 fingerprint of this server's major).
  if (through === 21) {
    const structure = STAFF_PROFILE_MEMBER_SELECT.structure!;
    const fp = structure.fingerprints[workspaceFingerprintMajor()];
    if (!fp) throw new Error('no declared level-21 fingerprint for this PostgreSQL major');
    const sql21 = provisionWorkspaceFunctionLevelSql(composeServerPathTemplateLevel21(), modulesThrough(20).map((m) => ({ id: m.id, version: m.version, checksum: moduleChecksum(m) })), 21, fp, structure.provisionFunctionLiteral!);
    const open21 = 'AS $provision$';
    return sql21.slice(sql21.indexOf(open21) + open21.length, sql21.lastIndexOf('$provision$'));
  }
  const fingerprint = EXPECTED_WORKSPACE_FINGERPRINTS[through];
  if (!fingerprint) throw new Error(`no approved expected fingerprint for module ${through}`);
  const modules = modulesThrough(through).map((m) => ({ id: m.id, version: m.version, checksum: moduleChecksum(m) }));
  const literal = through === 20 ? 'db:provision_workspace@WorkspaceGrantParityGuards1786721430000' : 'db:provision_workspace@StatementDispatchPointer1786721320000';
  const template = through === 20 ? composeServerPathTemplateV1GrantParity() : composeServerPathTemplateV1StatementPointer();
  const sql = provisionWorkspaceFunctionV3Sql(template, modules, fingerprint, literal);
  const open = 'AS $provision$';
  const start = sql.indexOf(open);
  const end = sql.lastIndexOf('$provision$');
  if (start < 0 || end <= start) throw new Error('could not locate the $provision$ body');
  const body = sql.slice(start + open.length, end);
  if (!body.includes(literal) || !body.includes('CWP01') || !body.includes('CWP02')) throw new Error(`derived v${through} body lacks its literal or guards`);
  return body;
}

describe('Phase B P8 provisioning guards + counts-only health (migrations 1786721210000, 1786721220000)', () => {
  jest.setTimeout(180_000);

  let app: INestApplication;
  let admin: DataSource;
  let runtime: DataSource;
  let factory: TestIdentityFactory;
  let org: Organisation;

  const http = () => request(app.getHttpServer());
  const body = () => {
    const sub = `p8d-${randomUUID().slice(0, 8)}`;
    return { name: `P8D ${sub}`, subdomain: sub };
  };
  const newManager = async (o: Organisation = org): Promise<{ id: TestIdentity; token: string }> => {
    const id = await factory.createInternalManager(o, { permissions: 'production', label: `p8d-${randomUUID().slice(0, 6)}`, workspace: false });
    return { id, token: await factory.login(id) };
  };
  /** A CREATING workspace owned by `m` (create while server-path provisioning is deferred: test seam). */
  const creatingWorkspace = async (m: { token: string }): Promise<string> => {
    return withServerProvisioningDeferred(async () => {
      const res = await http().post('/rest/v1/manager-workspaces').set('Authorization', `Bearer ${m.token}`).send(body());
      expect(res.body.schemaStatus).toBe('CREATING');
      return res.body.id as string;
    });
  };
  /** Runs core.provision_workspace as crewflow_app with the given identity bound; returns the outcome or the SQLSTATE. */
  const provisionAs = async (id: TestIdentity, workspaceId: string): Promise<string> => {
    const runner = runtime.createQueryRunner();
    await runner.startTransaction();
    try {
      await runner.query(`SELECT set_config('rab.organisation_id', $1, true), set_config('rab.user_id', $2, true)`, [id.organisationId, id.userId]);
      const [row] = await runner.query(`SELECT core.provision_workspace($1) AS outcome`, [workspaceId]);
      await runner.commitTransaction();
      return row.outcome as string;
    } catch (error) {
      await runner.rollbackTransaction();
      return `SQLSTATE ${(error as { code?: string; driverError?: { code?: string } }).driverError?.code ?? (error as { code?: string }).code}`;
    } finally {
      await runner.release();
    }
  };
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
  const ctxOf = (id: TestIdentity, extra: Partial<AuthContext> = {}): AuthContext =>
    ({ organisationId: id.organisationId, workspaceId: null, userId: id.userId, role: 'manager', ...extra }) as AuthContext;
  const schemaStatus = async (workspaceId: string) =>
    ((await admin.query(`SELECT schema_status FROM core.manager_workspace WHERE id = $1`, [workspaceId])) as Array<{ schema_status: string }>)[0]?.schema_status;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = applyGlobalValidationPipe(moduleRef.createNestApplication());
    await app.init();
    runtime = app.get(DataSource);
    admin = createAdminDataSource();
    await admin.initialize();
    factory = new TestIdentityFactory({ app, dataSource: runtime, adminDataSource: admin, tenantContext: app.get(TenantContextService), passwordHashing: app.get(PasswordHashingService) });
    org = await factory.createOrganisation('p8-drafts');
    // Invitation e-mail is queued only while a Worker heartbeat is fresh (same as initial-manager-invitation.integration.spec.ts).
    await app.get(ThrottlerRedisClientProvider).client.set(WORKER_HEARTBEAT_KEY, Date.now().toString(), 'EX', 300);
    const [{ current_user: who }] = await runtime.query('SELECT current_user');
    // BC-02 (owner-login architecture), merged with Agent 2's deferral-seam change: the suite runs as the CONFIGURED runtime
    // login (crewflow_owner on the owner-login CI database; crewflow_app only on a separated fixture) and never as the admin
    // superuser that seeds fixtures.
    expect(who).toBe(new URL(process.env.TEST_DATABASE_URL!).username);
    expect(who).not.toBe(integrationTestDatabase().admin.login);
    // D4: the approved body embeds the expected fingerprint of the server's major (PG16 and PG18 differ), so the table is
    // selected exactly as the runner selects it, before approvedProvisionBody() reads it in a test.
    await selectWorkspaceFingerprintsForServer((sql) => admin.query(sql));
  }, 180_000);

  afterAll(async () => {
    await admin?.destroy();
    await app?.close();
  });

  it('both migrations are applied with the reviewed shape (fails loudly, never skips); the deferred drift wrapper does not exist', async () => {
    const [guards] = await admin.query(PROVISION_WORKSPACE_STATE_SQL);
    // Privilege shape and guards: unchanged whichever approved body is installed.
    expect(guards).toMatchObject({ owner: 'crewflow', definer: true, path_ok: true, lock_timeout_ok: true, executors: 'crewflow,crewflow_app', has_guards: true });
    if (guards.is_guarded_body !== true) {
      // Phase D (owner-approved v19): StatementDispatchPointer1786721320000 replaces this migration's body with the module-19
      // body (same guards, its own app_version literal). Accepted ONLY when that migration is in the ledger AND the live body
      // is byte-for-byte the approved v19 SQL, derived exactly as the migration derives it — never "any body with guards".
      // Owner-login PAY-1: WorkspaceGrantParityGuards1786721430000 replaces it again with the module-20 body. The newest
      // approved migration in the ledger decides which reviewed body must be installed, byte for byte.
      const v19 = await admin.query(`SELECT 1 FROM core.migrations WHERE name = 'StatementDispatchPointer1786721320000'`);
      expect(v19).toHaveLength(1);
      const v20 = await admin.query(`SELECT 1 FROM core.migrations WHERE name = 'WorkspaceGrantParityGuards1786721430000'`);
      const l21 = await admin.query(`SELECT 1 FROM core.migrations WHERE name = 'WorkspaceStaffMemberSelect1786721480000'`);
      const [{ prosrc }] = await admin.query(`SELECT p.prosrc FROM pg_catalog.pg_proc p WHERE p.oid = 'core.provision_workspace(uuid)'::pg_catalog.regprocedure`);
      const l22 = await admin.query(`SELECT 1 FROM core.migrations WHERE name = 'WorkspaceCoreForeignKeyRemoval1786721530000'`);
      const l23 = await admin.query(`SELECT 1 FROM core.migrations WHERE name = 'WorkspaceStaffProfileWorkspaceRequiredValidated1786721595000'`);
      const l24 = await admin.query(`SELECT 1 FROM core.migrations WHERE name = 'StaffShiftTeamMultiRole1786721600000'`);
      const l25 = await admin.query(`SELECT 1 FROM core.migrations WHERE name = 'WorkspaceAttendanceStaffScope1786722120000'`);
      const l26 = await admin.query(`SELECT 1 FROM core.migrations WHERE name = 'WorkspaceAttendanceCorrectionInsertOnly1786722130000'`);
      const l27 = await admin.query(`SELECT 1 FROM core.migrations WHERE name = 'WorkspacePayrollRunTransitionGuard1786723510000'`);
      const l28 = await admin.query(`SELECT 1 FROM core.migrations WHERE name = 'WorkspaceAttendanceBreaksReceipts1786723530000'`);
      const l29 = await admin.query(`SELECT 1 FROM core.migrations WHERE name = 'WorkspaceStaffWriteGuard1786723620000'`);
      const l30 = await admin.query(`SELECT 1 FROM core.migrations WHERE name = 'WorkspaceVenueManagerStaffWorkerScan1786724010000'`);
      const l31 = await admin.query(`SELECT 1 FROM core.migrations WHERE name = 'WorkspaceScanIndexes1786724360000'`);
      expect(prosrc).toBe(approvedProvisionBody(l31.length === 1 ? 31 : l30.length === 1 ? 30 : l29.length === 1 ? 29 : l28.length === 1 ? 28 : l27.length === 1 ? 27 : l26.length === 1 ? 26 : l25.length === 1 ? 25 : l24.length === 1 ? 24 : l23.length === 1 ? 23 : l22.length === 1 ? 22 : l21.length === 1 ? 21 : v20.length === 1 ? 20 : 19));
    }
    expect(await admin.query(PROVISIONING_HEALTH_STATE_SQL)).toEqual([...PROVISIONING_HEALTH_EXPECTED_STATE]);
    const [{ n }] = await admin.query(`SELECT count(*)::int AS n FROM pg_proc WHERE pronamespace = 'core'::regnamespace AND proname = 'worker_record_workspace_schema_drift'`);
    expect(n).toBe(0);
    const ledger = await admin.query(`SELECT name FROM core.migrations WHERE name IN ('ProvisionWorkspaceGuards1786721210000', 'ProvisioningHealth1786721220000', 'DeploymentIdentity1786721200000') ORDER BY name`);
    expect(ledger.map((r: { name: string }) => r.name)).toEqual(['ProvisionWorkspaceGuards1786721210000', 'ProvisioningHealth1786721220000']);
    // Template + FORCE RLS preserved: the workspace-schema registry the function writes stays FORCE.
    const [reg] = await admin.query(`SELECT relrowsecurity AS enabled, relforcerowsecurity AS forced FROM pg_class WHERE oid = 'core.workspace_schema_registry'::regclass`);
    expect(reg).toEqual({ enabled: true, forced: true });
  });

  describe('the COMPLETE real owner workflow (owner decision B): invite -> activation -> first login -> preparation -> READY', () => {
    it('the owner is ACTIVE at the moment provisioning starts, and the guarded function builds READY in that same request', async () => {
      const target = await factory.createOrganisation('p8d-real-flow');
      const ceo = await factory.createInternalManager(target, { permissions: 'all', type: ManagerType.CEO, label: 'p8d-ceo' });
      const ceoToken = await factory.loginByEmail(ceo.email);
      const email = `im-${Date.now()}-p8d@example.test`;

      // 1. Invite the Initial Manager (real endpoint).
      const invited = await http().post('/rest/v1/managers/initial-manager-invite').set(auth(ceoToken)).send({ email, firstName: 'Ina', lastName: 'Owner' });
      expect(invited.status).toBe(201);
      const [user] = await admin.query(`SELECT id, status FROM core."user" WHERE organisation_id = $1 AND email = $2`, [target.id, email]);
      expect(user.status).toBe('invited');
      expect(await admin.query(`SELECT id FROM core.manager_workspace WHERE owner_user_id = $1`, [user.id])).toEqual([]);

      // 2. Account activation through the REAL activation endpoint, with the token from the queued invitation e-mail.
      const [invite] = await admin.query(`SELECT id FROM core.account_invite WHERE user_id = $1`, [user.id]);
      const [outbox] = await admin.query(`SELECT rendered_html FROM core.email_outbox WHERE account_invite_id = $1`, [invite.id]);
      const token = /token=([a-f0-9]+)/.exec(outbox.rendered_html)?.[1];
      expect(token).toBeDefined();
      expect((await http().post('/rest/v1/auth/activate-account').send({ token, newPassword: 'InitialOwner1!' })).status).toBe(200);
      const [afterActivation] = await admin.query(`SELECT status FROM core."user" WHERE id = $1`, [user.id]);

      // 3. First owner login.
      const login = await http().post('/rest/v1/auth/login').send({ email, password: 'InitialOwner1!', applicationTarget: 'manager_web' });
      expect(login.status).toBe(200);
      const access = login.body.accessToken as string;
      // The real flow: activate-account only sets the password (status stays 'invited'); the FIRST successful login is the
      // one place an account becomes 'active' (AuthService.login, invited -> active, audited). Provisioning needs a signed-in
      // session, so it can only ever start after that transition.
      const [afterLogin] = await admin.query(`SELECT status FROM core."user" WHERE id = $1`, [user.id]);

      // 4. Preparation: the web gate's GET me (no workspace yet), then POST create — which provisions in the same request.
      expect((await http().get('/rest/v1/manager-workspaces/me').set(auth(access))).status).toBe(404);
      const provisioning = app.get(WorkspaceProvisioningService, { strict: false });
      const original = provisioning.provisionOwnWorkspace.bind(provisioning);
      const statusAtStart: Array<{ status: string; organisation_active: boolean }> = [];
      const spy = jest.spyOn(provisioning, 'provisionOwnWorkspace').mockImplementation(async (ctx: AuthContext, workspaceId: string) => {
        // The owner's account and organisation state at the exact moment provisioning starts (just before the call).
        const [row] = await admin.query(
          `SELECT u.status, o.suspended_at IS NULL AS organisation_active FROM core."user" u JOIN core.organisation o ON o.id = u.organisation_id WHERE u.id = $1`,
          [ctx.userId],
        );
        statusAtStart.push(row);
        return original(ctx, workspaceId);
      });
      let created: request.Response;
      try {
        const sub = `p8d-${randomUUID().slice(0, 8)}`;
        created = await http().post('/rest/v1/manager-workspaces').set(auth(access)).send({ name: `P8D ${sub}`, subdomain: sub });
      } finally {
        spy.mockRestore();
      }
      // eslint-disable-next-line no-console
      console.log(`[p8d real-flow evidence] status after activation=${afterActivation.status}; after first login=${afterLogin.status}; at provisioning start=${JSON.stringify(statusAtStart)}; create=${created.status} ${created.body.schemaStatus}`);
      expect(afterActivation.status).toBe('invited');
      expect(afterLogin.status).toBe('active');
      expect(statusAtStart).toEqual([{ status: 'active', organisation_active: true }]);
      expect(created.status).toBe(201);
      // READY can only come from the guarded function, which itself refuses a non-active owner (CWP02) in this transaction.
      expect(created.body.schemaStatus).toBe('READY');
      expect(await schemaStatus(created.body.id)).toBe('READY');
      const [audit] = await admin.query(
        `SELECT count(*)::int AS n FROM core.audit_log WHERE entity_id = $1 AND action = 'manager_workspace.provisioned'`,
        [created.body.id],
      );
      expect(audit.n).toBe(1);
      const me = await http().get('/rest/v1/manager-workspaces/me?fresh=1').set(auth(access));
      expect(me.body).toMatchObject({ id: created.body.id, schemaStatus: 'READY' });
    });
  });

  describe('platform administrators get NO exemption (owner decision B)', () => {
    it('suspended organisation: the guard lets a platform admin through, the service refuses (403) and so does the function (CWP01)', async () => {
      const suspendedOrg = await factory.createOrganisation('p8d-pa-suspended');
      const pa = await newManager(suspendedOrg);
      await factory.grantPlatformAdmin(pa.id.userId);
      const ws = await creatingWorkspace(pa);
      await admin.query(`UPDATE core.organisation SET suspended_at = now(), suspended_by = $2, suspended_reason = 'p8 platform admin' WHERE id = $1`, [suspendedOrg.id, pa.id.userId]);
      try {
        // Route: past OrganisationSuspendedGuard (platform-admin exemption) — refused by the SERVICE, not the guard (401).
        const sub = `p8d-${randomUUID().slice(0, 8)}`;
        const res = await http().post('/rest/v1/manager-workspaces').set(auth(pa.token)).send({ name: `P8D ${sub}`, subdomain: sub });
        expect(res.status).toBe(403);
        expect(res.body).toMatchObject({ code: 'ORGANISATION_SUSPENDED' });
        // Service, as a platform admin (no guard at all).
        const service = app.get(ManagerWorkspaceService, { strict: false });
        const provisioning = app.get(WorkspaceProvisioningService, { strict: false });
        const asAdmin = ctxOf(pa.id, { isPlatformAdmin: true } as Partial<AuthContext>);
        const createError = await service.create(asAdmin, { name: 'P8D admin', subdomain: `p8d-${randomUUID().slice(0, 8)}` }).catch((e) => e);
        expect(createError).toBeInstanceOf(ForbiddenException);
        expect(createError.getResponse()).toMatchObject({ code: 'ORGANISATION_SUSPENDED' });
        const provisionError = await provisioning.provisionOwnWorkspace(asAdmin, ws).catch((e) => e);
        expect(provisionError).toBeInstanceOf(ForbiddenException);
        // The function itself, as crewflow_app with the platform admin's identity bound.
        expect(await provisionAs(pa.id, ws)).toBe('SQLSTATE CWP01');
        expect(await schemaStatus(ws)).toBe('CREATING');
      } finally {
        await admin.query(`UPDATE core.organisation SET suspended_at = NULL, suspended_by = NULL, suspended_reason = NULL WHERE id = $1`, [suspendedOrg.id]);
        await admin.query(`DELETE FROM core.platform_admin WHERE user_id = $1`, [pa.id.userId]);
      }
    });

    it('a platform admin whose own account is not active is refused by the service (403) and the function (CWP02)', async () => {
      const pa = await newManager();
      await factory.grantPlatformAdmin(pa.id.userId);
      const ws = await creatingWorkspace(pa);
      try {
        await admin.query(`UPDATE core."user" SET status = 'suspended' WHERE id = $1`, [pa.id.userId]);
        const provisioning = app.get(WorkspaceProvisioningService, { strict: false });
        const error = await provisioning.provisionOwnWorkspace(ctxOf(pa.id, { isPlatformAdmin: true } as Partial<AuthContext>), ws).catch((e) => e);
        expect(error).toBeInstanceOf(ForbiddenException);
        expect(error.getResponse()).toMatchObject({ code: 'ACCOUNT_NOT_ACTIVE' });
        expect(await provisionAs(pa.id, ws)).toBe('SQLSTATE CWP02');
        expect(await schemaStatus(ws)).toBe('CREATING');
      } finally {
        await admin.query(`DELETE FROM core.platform_admin WHERE user_id = $1`, [pa.id.userId]);
      }
    });

    it('a platform admin cannot provision ANOTHER owner\'s workspace: P0002 / 404, never a 403 that confirms it exists', async () => {
      const victim = await newManager();
      const ws = await creatingWorkspace(victim);
      const pa = await newManager();
      await factory.grantPlatformAdmin(pa.id.userId);
      try {
        expect(await provisionAs(pa.id, ws)).toBe('SQLSTATE P0002');
        const provisioning = app.get(WorkspaceProvisioningService, { strict: false });
        await expect(provisioning.provisionOwnWorkspace(ctxOf(pa.id, { isPlatformAdmin: true } as Partial<AuthContext>), ws)).rejects.toBeInstanceOf(NotFoundException);
        expect(await schemaStatus(ws)).toBe('CREATING');
      } finally {
        await admin.query(`DELETE FROM core.platform_admin WHERE user_id = $1`, [pa.id.userId]);
      }
    });
  });

  describe('non-active statuses at the service layer (owner decision B: only ACTIVE owner accounts provision)', () => {
    it.each(['invited', 'suspended', 'deactivated'])('status %s: service 403 ACCOUNT_NOT_ACTIVE and function CWP02, nothing built', async (status) => {
      const m = await newManager();
      const ws = await creatingWorkspace(m);
      await admin.query(`UPDATE core."user" SET status = $2 WHERE id = $1`, [m.id.userId, status]);
      const provisioning = app.get(WorkspaceProvisioningService, { strict: false });
      const error = await provisioning.provisionOwnWorkspace(ctxOf(m.id), ws).catch((e) => e);
      expect(error).toBeInstanceOf(ForbiddenException);
      expect(error.getResponse()).toMatchObject({ code: 'ACCOUNT_NOT_ACTIVE' });
      expect(await provisionAs(m.id, ws)).toBe('SQLSTATE CWP02');
      expect(await schemaStatus(ws)).toBe('CREATING');
    });
  });

  describe('guarded core.provision_workspace (gates 3, 4)', () => {
    it('suspended organisation: CWP01 from the function itself, nothing built; HTTP answers 401 (guard) / the service 403', async () => {
      const suspended = await factory.createOrganisation('p8d-suspended');
      const m = await newManager(suspended);
      const ws = await creatingWorkspace(m);
      await admin.query(`UPDATE core.organisation SET suspended_at = now(), suspended_by = $2, suspended_reason = 'p8 drafts' WHERE id = $1`, [suspended.id, m.id.userId]);
      try {
        expect(await provisionAs(m.id, ws)).toBe('SQLSTATE CWP01');
        expect(await schemaStatus(ws)).toBe('CREATING');
      } finally {
        await admin.query(`UPDATE core.organisation SET suspended_at = NULL, suspended_by = NULL, suspended_reason = NULL WHERE id = $1`, [suspended.id]);
      }
      expect(await provisionAs(m.id, ws)).toBe('READY');
    });

    it('account not active: CWP02, nothing built', async () => {
      const m = await newManager();
      const ws = await creatingWorkspace(m);
      await admin.query(`UPDATE core."user" SET status = 'deactivated' WHERE id = $1`, [m.id.userId]);
      expect(await provisionAs(m.id, ws)).toBe('SQLSTATE CWP02');
      expect(await schemaStatus(ws)).toBe('CREATING');
    });

    it('a foreign id is still P0002 (no suspension disclosure), and the victim is untouched', async () => {
      const victim = await newManager();
      const ws = await creatingWorkspace(victim);
      const attacker = await newManager();
      await admin.query(`UPDATE core."user" SET status = 'deactivated' WHERE id = $1`, [attacker.id.userId]);
      expect(await provisionAs(attacker.id, ws)).toBe('SQLSTATE P0002');
      expect(await schemaStatus(ws)).toBe('CREATING');
    });
  });

  describe('one advisory-lock keyspace with the worker provisioner (gate 8)', () => {
    it('a worker cycle holding its session lock makes the API wait; releasing it lets the same request finish READY', async () => {
      const m = await newManager();
      const ws = await creatingWorkspace(m);
      const worker = new Client({ connectionString: appUrl });
      await worker.connect();
      try {
        // Exactly the former Worker provisioner's statement (removed in Part C4): any session lock on this key still makes the API wait.
        const [{ locked }] = (await worker.query(`SELECT pg_try_advisory_lock(hashtext('rab_workspace_provisioning')) AS locked`)).rows;
        expect(locked).toBe(true);
        const pending = provisionAs(m.id, ws);
        await new Promise((r) => setTimeout(r, 1_500));
        const waiting = await admin.query(`SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND mode = 'ShareLock'`);
        expect(waiting[0].n).toBeGreaterThanOrEqual(1);
        expect(await schemaStatus(ws)).toBe('CREATING');
        await worker.query(`SELECT pg_advisory_unlock(hashtext('rab_workspace_provisioning'))`);
        expect(await pending).toBe('READY');
      } finally {
        await worker.end();
      }
    });

    it('while any API provisioning holds the shared lock, the worker\'s non-blocking try-lock fails (it skips its tick)', async () => {
      const runner = runtime.createQueryRunner();
      const worker = new Client({ connectionString: appUrl });
      await worker.connect();
      await runner.startTransaction();
      try {
        await runner.query(`SELECT pg_advisory_xact_lock_shared(hashtext('rab_workspace_provisioning')::bigint)`);
        const [{ locked }] = (await worker.query(`SELECT pg_try_advisory_lock(hashtext('rab_workspace_provisioning')) AS locked`)).rows;
        expect(locked).toBe(false);
      } finally {
        await runner.rollbackTransaction();
        await runner.release();
        await worker.end();
      }
    });
  });

  describe('counts-only health definer (gates 10, 14)', () => {
    it('counts stale CREATING (> 10 min) and FAILED across organisations; never a fresh CREATING, READY, NULL or SUPERSEDED row', async () => {
      const before = (await runtime.query(`SELECT creating_over_10_min, failed FROM core.worker_workspace_provisioning_health()`))[0];
      const otherOrg = await factory.createOrganisation('p8d-health-other');
      const stale = await newManager(otherOrg);
      const staleWs = await creatingWorkspace(stale);
      await admin.query(`UPDATE core.manager_workspace SET created_at = now() - interval '20 minutes' WHERE id = $1`, [staleWs]);
      const fresh = await newManager();
      await creatingWorkspace(fresh);
      const failed = await newManager();
      const failedWs = await creatingWorkspace(failed);
      await admin.query(`UPDATE core.manager_workspace SET schema_status = 'FAILED' WHERE id = $1`, [failedWs]);

      const [after] = await runtime.query(`SELECT creating_over_10_min, failed FROM core.worker_workspace_provisioning_health()`);
      expect(Object.keys(after).sort()).toEqual(['creating_over_10_min', 'failed']);
      expect(after.creating_over_10_min - before.creating_over_10_min).toBe(1);
      expect(after.failed - before.failed).toBe(1);
      // Without the definer the runtime role sees no workspace at all (fail closed, no tenant context).
      const [{ n }] = await runtime.query(`SELECT count(*)::int AS n FROM core.manager_workspace`);
      expect(n).toBe(0);
    });

    it('EXECUTE: crewflow_app only (never PUBLIC, never crewflow); the crewflow-only drift recorder stays out of crewflow_app reach', async () => {
      const [row] = await admin.query(`
        SELECT has_function_privilege('crewflow_app', 'core.worker_workspace_provisioning_health()', 'EXECUTE') AS app,
               has_function_privilege('crewflow', 'core.worker_workspace_provisioning_health()', 'EXECUTE') AS crewflow,
               has_function_privilege('crewflow_app', 'core.record_workspace_schema_drift(uuid)', 'EXECUTE') AS recorder_app,
               (SELECT proacl::text FROM pg_proc WHERE oid = 'core.worker_workspace_provisioning_health()'::regprocedure) !~ '(^|[{,])=X' AS no_public`);
      expect(row).toEqual({ app: true, crewflow: false, recorder_app: false, no_public: true });
    });

    it('returns exactly two integer columns and takes no argument (no identifier can leave, no row can be selected)', async () => {
      const cols = await admin.query(`
        SELECT u.n AS name, format_type(u.t, NULL) AS type
          FROM pg_proc p, unnest(p.proallargtypes, p.proargnames) WITH ORDINALITY AS u(t, n, o)
         WHERE p.oid = 'core.worker_workspace_provisioning_health()'::regprocedure ORDER BY u.o`);
      expect(cols).toEqual([{ name: 'creating_over_10_min', type: 'integer' }, { name: 'failed', type: 'integer' }]);
      const [{ nargs }] = await admin.query(`SELECT pronargs::int AS nargs FROM pg_proc WHERE oid = 'core.worker_workspace_provisioning_health()'::regprocedure`);
      expect(nargs).toBe(0);
    });
  });

  describe('down() / up() round trip (restricted to a rolled-back transaction)', () => {
    it('down() restores the 1786721090000 body and drops the health definer; up() re-applies; the privilege shape holds throughout', async () => {
      const runner = admin.createQueryRunner();
      await runner.startTransaction();
      try {
        await new ProvisioningHealth1786721220000().down(runner);
        await new ProvisionWorkspaceGuards1786721210000().down(runner);
        const [restored] = await runner.query(PROVISION_WORKSPACE_STATE_SQL);
        expect(restored).toMatchObject({ is_previous_body: true, is_guarded_body: false, has_guards: false, executors: 'crewflow,crewflow_app' });
        expect(await runner.query(PROVISIONING_HEALTH_STATE_SQL)).toEqual([]);

        await new ProvisionWorkspaceGuards1786721210000().up(runner);
        await new ProvisioningHealth1786721220000().up(runner);
        const [reapplied] = await runner.query(PROVISION_WORKSPACE_STATE_SQL);
        expect(reapplied).toMatchObject({ is_guarded_body: true, has_guards: true, executors: 'crewflow,crewflow_app' });
        expect(await runner.query(PROVISIONING_HEALTH_STATE_SQL)).toEqual([...PROVISIONING_HEALTH_EXPECTED_STATE]);
      } finally {
        await runner.rollbackTransaction();
        await runner.release();
      }
    });
  });
});
