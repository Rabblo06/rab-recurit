import 'reflect-metadata';
import { Client } from 'pg';

import { integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';
import { resolveIntegrationTestDatabase } from '../../database/typeorm/core/test-database-guard';
import { WorkspaceSchemaProvisioningError } from '../../database/typeorm/workspace-schema/provision-workspace-schema';
import { provisionTypeScript, registryOf, seedWorkspace } from './helpers/workspace-fixtures';

/**
 * Part C4 (owner decision 2026-12-11): re-homed from the Worker's workspace-provisioning.integration.spec.ts, which tested
 * the removed Worker provisioning cycle. A workspace schema is built only on the server (core.provision_workspace, covered
 * by server-path-provisioning-db / -api and upgrade-ledger/server-path-structure-level). The TypeScript builder
 * (provisionWorkspaceSchema) stays as the parity reference and test-fixture builder, with no runtime caller; the two
 * assertions of the old suite that were about it, not about the cycle, live here:
 *   - a workspace nobody provisions stays CREATING with no registry row (nothing builds it in the background any more);
 *   - the safe-error contract: a failure never leaks the raw message into the error or the registry.
 * The old suite's other cases map to the server path: READY + structural contract (§12.1, §12.14, §12.15), a READY
 * workspace is never rebuilt (§12.10), a mid-template failure rolls back to zero objects with a safe FAILED and a retry from
 * FAILED succeeds (§12.12, §12.13), and one workspace never touches another (§12.16).
 */
const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;
jest.setTimeout(120_000);

describeIfDb('the TypeScript workspace builder (C4: no runtime caller; parity reference and fixture builder)', () => {
  const { adminUrl } = RUN ? resolveIntegrationTestDatabase(process.env) : ({} as never);
  let admin: Client;

  beforeAll(async () => {
    admin = new Client({ connectionString: adminUrl });
    await admin.connect();
  });

  afterAll(async () => {
    await admin.end();
  });

  it('a workspace nobody provisions stays CREATING with no registry row (nothing builds it in the background)', async () => {
    const ws = await seedWorkspace(admin, `c4-untouched-${Date.now()}`);
    expect(await registryOf(admin, ws.id)).toBeFalsy();
    const { rows } = await admin.query(`SELECT schema_status FROM core.manager_workspace WHERE id = $1`, [ws.id]);
    expect(rows[0].schema_status).toBe('CREATING');
    const { rows: schema } = await admin.query(`SELECT 1 FROM pg_namespace WHERE nspname = $1`, [ws.schema]);
    expect(schema).toHaveLength(0);
  });

  it('a WorkspaceSchemaProvisioningError never leaks the raw injected message (safe-error contract)', async () => {
    const ws = await seedWorkspace(admin, `c4-safe-error-${Date.now()}`);
    const attempt = provisionTypeScript(adminUrl, ws, {
      afterApply: async () => {
        throw new Error('SECRET-SQL-DETAIL-that-must-never-reach-the-registry');
      },
    });
    await expect(attempt).rejects.toBeInstanceOf(WorkspaceSchemaProvisioningError);
    await expect(attempt).rejects.not.toThrow(/SECRET-SQL-DETAIL/);
    const { rows } = await admin.query(`SELECT migration_error FROM core.workspace_schema_registry WHERE workspace_id = $1`, [ws.id]);
    expect(rows[0]?.migration_error ?? '').not.toContain('SECRET-SQL-DETAIL');
  });
});
