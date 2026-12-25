import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { DataSource, EntityManager } from 'typeorm';

import { AppModule } from '../../app.module';
import { integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';
import { PasswordHashingService } from '../../engine/core-modules/auth/services/password-hashing.service';
import { TenantContextService } from '../../engine/core-modules/tenant/tenant-context.service';
import { applyGlobalValidationPipe } from '../../engine/utils/global-validation-pipe';
import { LogicFunctionRepository } from '../../modules/logic-function/services/logic-function.repository';
import { createAdminDataSource } from './helpers/admin-datasource';
import { TestIdentity, TestIdentityFactory } from './helpers/test-identities';

/**
 * core.logic_function on real PostgreSQL under the RUNTIME role (crewflow_app, no BYPASSRLS): the CLAUDE.md "Testing floor"
 * for a new tenant table — a query with NO tenant context returns zero rows — plus the owner privacy the feature needs:
 * another owner in the same workspace, another workspace and another organisation all read zero rows, cannot update,
 * cannot insert as someone else; the CHECKs hold; there is no DELETE privilege; a non-eligible user cannot write.
 *
 * Written 2026-12-25 with be-core; runs once a disposable test database is allowed (Docker is off on the dev laptop).
 */
const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;

const SOURCE = 'export const main = async () => ({ ok: true });';
const pgCode = (e: unknown) => (e as { driverError?: { code?: string }; code?: string })?.driverError?.code ?? (e as { code?: string })?.code;
const SCHEMA = JSON.stringify({ type: 'object', properties: {}, required: [], additionalProperties: false });

describeIfDb('core.logic_function RLS (integration)', () => {
  jest.setTimeout(180_000);

  let app: INestApplication;
  let admin: DataSource;
  let runtime: DataSource;
  let factory: TestIdentityFactory;

  /** One transaction on the runtime connection with exactly the given identity bound (the RLS GUCs). */
  const as = <T>(who: { organisationId: string; workspaceId: string | null; userId: string }, fn: (m: EntityManager) => Promise<T>) =>
    runtime.transaction(async (m) => {
      await m.query(`SELECT set_config('rab.organisation_id', $1, true), set_config('rab.workspace_id', $2, true), set_config('rab.user_id', $3, true)`, [
        who.organisationId,
        who.workspaceId ?? '',
        who.userId,
      ]);
      return fn(m);
    });
  const insert = (m: EntityManager, owner: { organisationId: string; workspaceId: string | null; userId: string }, over: Record<string, unknown> = {}) =>
    m.query(
      `INSERT INTO core.logic_function (organisation_id, workspace_id, owner_user_id, name, timeout_seconds, mode, source, tool_input_schema, is_tool)
       VALUES ($1, $2, $3, $4, $5, 'code', $6, $7::jsonb, $8) RETURNING id`,
      [owner.organisationId, owner.workspaceId, owner.userId, over.name ?? `fn-${randomUUID().slice(0, 8)}`, over.timeout ?? 300, over.source ?? SOURCE, SCHEMA, over.ai ?? false],
    ) as Promise<Array<{ id: string }>>;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = applyGlobalValidationPipe(moduleRef.createNestApplication());
    await app.init();
    admin = createAdminDataSource();
    await admin.initialize();
    runtime = moduleRef.get(DataSource);
    factory = new TestIdentityFactory({
      app,
      dataSource: runtime,
      adminDataSource: admin,
      tenantContext: moduleRef.get(TenantContextService),
      passwordHashing: moduleRef.get(PasswordHashingService),
    });
  });
  afterAll(async () => {
    await app?.close();
    await admin?.destroy();
  });

  async function ceo(label: string): Promise<TestIdentity> {
    return factory.createCeo(await factory.createOrganisation(label), { permissions: 'production' });
  }

  it('the runtime role has no BYPASSRLS, and with NO tenant context every read is zero rows and every write refused', async () => {
    const a = await ceo('lf-rls-none');
    const [{ id }] = await as(a, (m) => insert(m, a));
    const [{ rolbypassrls }] = await runtime.query(`SELECT rolbypassrls FROM pg_roles WHERE rolname = current_user`);
    expect(rolbypassrls).toBe(false);
    expect(await runtime.query(`SELECT * FROM core.logic_function`)).toEqual([]);
    expect(await runtime.query(`SELECT count(*)::int AS n FROM core.logic_function WHERE id = $1`, [id])).toEqual([{ n: 0 }]);
    await expect(runtime.query(`INSERT INTO core.logic_function (organisation_id, workspace_id, owner_user_id, name, mode, source) VALUES ($1, $2, $3, 'x1', 'code', 'x')`, [a.organisationId, a.workspaceId, a.userId])).rejects.toThrow(/row-level security/);
    expect(await runtime.query(`UPDATE core.logic_function SET description = 'x' WHERE id = $1 RETURNING id`, [id])).toEqual([[], 0]);
    expect(await as(a, (m) => m.query(`SELECT id FROM core.logic_function WHERE id = $1`, [id]))).toEqual([{ id }]);
  });

  it('private per owner: another member of the SAME workspace reads zero rows (and zero in a count), cannot update or insert as the owner', async () => {
    const a = await ceo('lf-rls-member');
    const b = await factory.createInternalManager({ id: a.organisationId } as never, { permissions: 'production' });
    const [{ id }] = await as(a, (m) => insert(m, a));
    const bInA = { organisationId: a.organisationId, workspaceId: a.workspaceId, userId: b.userId }; // B naming A's workspace
    for (const who of [bInA, b]) {
      expect(await as(who, (m) => m.query(`SELECT * FROM core.logic_function`))).toEqual([]);
      expect(await as(who, (m) => m.query(`SELECT count(*)::int AS n FROM core.logic_function`))).toEqual([{ n: 0 }]);
      expect(await as(who, (m) => m.query(`UPDATE core.logic_function SET description = 'mine' WHERE id = $1 RETURNING id`, [id]))).toEqual([[], 0]);
    }
    await expect(as(bInA, (m) => insert(m, a))).rejects.toThrow(/row-level security/);
    // The repository (layer 3) answers null for B as well, on a manager bound to B.
    const repo = app.get(LogicFunctionRepository);
    expect(await as(bInA, (m) => repo.findOwnedTx(m, bInA as never, id))).toBeNull();
  });

  it('another organisation reads zero rows and cannot write into the first organisation', async () => {
    const a = await ceo('lf-rls-org-a');
    const c = await ceo('lf-rls-org-c');
    const [{ id }] = await as(a, (m) => insert(m, a));
    expect(await as(c, (m) => m.query(`SELECT * FROM core.logic_function WHERE id = $1`, [id]))).toEqual([]);
    await expect(as(c, (m) => insert(m, a))).rejects.toThrow();
  });

  it('a row can never be moved to another owner, workspace or organisation (WITH CHECK), and there is no DELETE privilege', async () => {
    const a = await ceo('lf-rls-move');
    const [{ id }] = await as(a, (m) => insert(m, a));
    // Both runtime topologies refuse with 42501: crewflow_app by the column grant, the owner login by the BEFORE UPDATE
    // grant-parity trigger (it fires before the RLS WITH CHECK).
    await expect(as(a, (m) => m.query(`UPDATE core.logic_function SET owner_user_id = $2 WHERE id = $1`, [id, randomUUID()]))).rejects.toThrow(/permission denied/);
    // DELETE and TRUNCATE: 42501 in both topologies, crewflow_app by the missing privilege, the owner login by the
    // per-STATEMENT parity triggers (so even a DELETE that RLS leaves with no row, and a TRUNCATE, which RLS never filters).
    for (const sql of [`DELETE FROM core.logic_function WHERE id = $1`, `DELETE FROM core.logic_function WHERE false`]) {
      const params = sql.includes('$1') ? [id] : [];
      expect({ sql, code: pgCode(await as(a, (m) => m.query(sql, params)).catch((e: unknown) => e)) }).toEqual({ sql, code: '42501' });
    }
    expect(pgCode(await as(a, (m) => m.query(`TRUNCATE core.logic_function`)).catch((e: unknown) => e))).toBe('42501');
    expect(await admin.query(`SELECT count(*)::int AS n FROM core.logic_function WHERE id = $1`, [id])).toEqual([{ n: 1 }]);
  });

  it('a soft-deleted row is never updated again (USING deleted_at IS NULL): it cannot be restored; a live row still soft-deletes', async () => {
    const a = await ceo('lf-rls-restore');
    const [{ id }] = await as(a, (m) => insert(m, a));
    // The owner's own soft delete of a LIVE row passes (WITH CHECK does not look at deleted_at).
    const deleted = (await as(a, (m) => m.query(`UPDATE core.logic_function SET deleted_at = now(), version = version + 1 WHERE id = $1 RETURNING version`, [id]))) as [
      Array<{ version: number }>,
      number,
    ];
    expect(deleted[1]).toBe(1);
    // A direct restore, or any other change, of the deleted row matches nothing for the runtime: 0 rows, no error.
    for (const sql of [
      `UPDATE core.logic_function SET deleted_at = NULL WHERE id = $1`,
      `UPDATE core.logic_function SET deleted_at = NULL, version = version + 1, updated_at = now() WHERE id = $1`,
      `UPDATE core.logic_function SET description = 'changed after delete' WHERE id = $1`,
    ]) {
      const result = (await as(a, (m) => m.query(sql, [id]))) as [unknown[], number];
      expect({ sql, affected: result[1] }).toEqual({ sql, affected: 0 });
    }
    expect(await admin.query(`SELECT deleted_at IS NOT NULL AS deleted, version, description FROM core.logic_function WHERE id = $1`, [id])).toEqual([
      { deleted: true, version: 2, description: '' },
    ]);
  });

  it('the CHECKs: timeout 1..900, deleted functions are never AI tools, one live name per owner', async () => {
    const a = await ceo('lf-rls-checks');
    for (const timeout of [0, 901]) await expect(as(a, (m) => insert(m, a, { timeout }))).rejects.toThrow(/logic_function_timeout_check/);
    const [{ id }] = await as(a, (m) => insert(m, a, { name: 'dup-name', ai: true }));
    await expect(as(a, (m) => insert(m, a, { name: 'dup-name' }))).rejects.toThrow(/logic_function_owner_name_key/);
    await expect(as(a, (m) => m.query(`UPDATE core.logic_function SET deleted_at = now() WHERE id = $1`, [id]))).rejects.toThrow(/logic_function_deleted_not_tool_check/);
    await as(a, (m) => m.query(`UPDATE core.logic_function SET deleted_at = now(), is_tool = false WHERE id = $1`, [id]));
    await expect(as(a, (m) => insert(m, a, { name: 'dup-name' }))).resolves.toHaveLength(1); // a deleted name is reusable
  });

  it('a user who LOSES AI eligibility keeps read access to their own rows but can neither insert nor update one', async () => {
    const a = await ceo('lf-rls-eligible');
    const [{ id }] = await as(a, (m) => insert(m, a, { ai: true }));
    // Deterministic: archive the CEO's manager profile (admin connection), so core.ai_actor_eligible() is false for A.
    // archived_at and archived_by are set together (manager_profile_archived_pair_check), as every archive path does.
    await admin.query(`UPDATE core.manager_profile SET archived_at = now(), archived_by = $1 WHERE user_id = $1 AND organisation_id = $2`, [a.userId, a.organisationId]);
    const [{ eligible }] = await as(a, (m) => m.query(`SELECT core.ai_actor_eligible() AS eligible`));
    expect(eligible).toBe(false);
    await expect(as(a, (m) => m.query(`SELECT id FROM core.logic_function WHERE id = $1`, [id]))).resolves.toHaveLength(1);
    await expect(as(a, (m) => insert(m, a))).rejects.toThrow(/row-level security/);
    await expect(as(a, (m) => m.query(`UPDATE core.logic_function SET description = 'x' WHERE id = $1`, [id]))).rejects.toThrow(/row-level security/);
    // Owner decision 2026-12-25: the function stops running and leaves the AI tools at once (the read port), the row stays.
    const repo = app.get(LogicFunctionRepository);
    const actor = { organisationId: a.organisationId, workspaceId: a.workspaceId!, userId: a.userId };
    expect(await as(a, (m) => repo.findOwned(m, actor, id))).toBeNull();
    expect(await as(a, (m) => repo.listAiTools(m, actor))).toEqual([]);
    expect(await admin.query(`SELECT count(*)::int AS n FROM core.logic_function WHERE id = $1`, [id])).toEqual([{ n: 1 }]);
  });

  it('kept for audit: both foreign keys are RESTRICT, and the owner-login grant-parity triggers are attached', async () => {
    const fks = await admin.query(
      `SELECT conname, confdeltype FROM pg_constraint WHERE conrelid = 'core.logic_function'::regclass AND contype = 'f' ORDER BY conname`,
    );
    expect(fks).toEqual([
      { conname: 'logic_function_owner_fkey', confdeltype: 'r' },
      { conname: 'logic_function_workspace_fkey', confdeltype: 'r' },
    ]);
    const triggers = await admin.query(
      `SELECT tgname FROM pg_trigger WHERE tgrelid = 'core.logic_function'::regclass AND NOT tgisinternal AND tgenabled = 'O' ORDER BY tgname`,
    );
    expect(triggers.map((t: { tgname: string }) => t.tgname)).toEqual(['_logic_function_grant_parity_delete', '_logic_function_grant_parity_truncate', '_logic_function_grant_parity_update']);
  });

  it('the SAME owner bound to another workspace reads zero rows and cannot update', async () => {
    const a = await ceo('lf-rls-workspace');
    const [{ id }] = await as(a, (m) => insert(m, a));
    const elsewhere = { ...a, workspaceId: randomUUID() };
    await expect(as(elsewhere, (m) => m.query(`SELECT id FROM core.logic_function`))).resolves.toHaveLength(0);
    expect(await as(elsewhere, (m) => m.query(`UPDATE core.logic_function SET description = 'x' WHERE id = $1 RETURNING id`, [id]))).toEqual([[], 0]);
  });
});
