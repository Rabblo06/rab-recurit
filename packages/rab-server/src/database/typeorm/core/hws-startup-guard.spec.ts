import { DataSource, Entity, PrimaryGeneratedColumn } from 'typeorm';

import { boundSchemaOf } from '../../../engine/core-modules/tenant/schema-bound-entity-manager';
import { assertHwsStartupInvariants, HwsStartupError } from './hws-startup-guard';

/**
 * C2-1 (review I1) + Part C4: the startup guard builds the 'core' schema-bound entity metadata, then runs its five invariant
 * checks on EVERY start (there is no HWS off mode any more). A build-time refusal or a broken invariant refuses to start
 * (HwsStartupError) instead of failing the first tenant transaction. No database: the one query is mocked.
 */
@Entity({ name: 'c21_guard_ok', schema: 'core' })
class C21GuardOk {
  @PrimaryGeneratedColumn('uuid') id!: string;
}
@Entity({ name: 'c21_guard_lookalike', schema: 'core' })
class C21GuardLookalike {
  static useDataSource(): void {}
  @PrimaryGeneratedColumn('uuid') id!: string;
}
/** A workspace table (no fixed schema), as the real workspace entities declare it. */
@Entity({ name: 'venue' })
class C4WorkspaceVenue {
  @PrimaryGeneratedColumn('uuid') id!: string;
}
/** A workspace table wrongly pinned to core (check 3). */
@Entity({ name: 'shift', schema: 'core' })
class C4PinnedShift {
  @PrimaryGeneratedColumn('uuid') id!: string;
}
/** A core table without schema:'core' (check 4). */
@Entity({ name: 'c4_unpinned_core' })
class C4UnpinnedCore {
  @PrimaryGeneratedColumn('uuid') id!: string;
}

async function built(entities: unknown[], migrationsTableName: string | undefined = 'core.migrations'): Promise<DataSource> {
  const ds = new DataSource({ type: 'postgres', entities: entities as never, ...(migrationsTableName ? { migrationsTableName } : {}) });
  await (ds as unknown as { buildMetadatas(): Promise<void> }).buildMetadatas();
  jest.spyOn(ds, 'query').mockRejectedValue(new Error('unexpected query'));
  return ds;
}

const registryExists = (ds: DataSource, exists: boolean) => (ds.query as jest.Mock).mockResolvedValueOnce([{ exists }]);

describe('assertHwsStartupInvariants (Part C4: unconditional)', () => {
  it('passes when every invariant holds: one query (the registry exists), no switch read', async () => {
    const ds = await built([C21GuardOk, C4WorkspaceVenue]);
    registryExists(ds, true);
    await expect(assertHwsStartupInvariants(ds)).resolves.toBeUndefined();
    expect(ds.query).toHaveBeenCalledTimes(1);
    expect((ds.query as jest.Mock).mock.calls[0][0]).toContain("to_regclass('core.workspace_schema_registry')");
  });

  it('1. refuses to start when core.workspace_schema_registry does not exist', async () => {
    const ds = await built([C21GuardOk]);
    registryExists(ds, false);
    await expect(assertHwsStartupInvariants(ds)).rejects.toThrow(/core\.workspace_schema_registry does not exist.*Refusing to start/);
  });

  it('3. refuses a workspace entity that declares a fixed schema', async () => {
    const ds = await built([C21GuardOk, C4PinnedShift]);
    registryExists(ds, true);
    await expect(assertHwsStartupInvariants(ds)).rejects.toThrow(/C4PinnedShift \(table "shift"\) is a physical workspace table but declares a fixed schema/);
  });

  it('4. refuses a non-workspace entity without schema:\'core\'', async () => {
    const ds = await built([C21GuardOk, C4UnpinnedCore]);
    registryExists(ds, true);
    await expect(assertHwsStartupInvariants(ds)).rejects.toThrow(/C4UnpinnedCore \(table "c4_unpinned_core"\) is not one of the workspace tables/);
  });

  it('5. refuses an unqualified migrations table', async () => {
    const ds = await built([C21GuardOk], 'migrations');
    registryExists(ds, true);
    await expect(assertHwsStartupInvariants(ds)).rejects.toThrow(/migrationsTableName is "migrations", not the schema-qualified "core.migrations"/);
  });

  it('a build-time refusal refuses to start (HwsStartupError) before any query', async () => {
    const ds = await built([C21GuardOk, C21GuardLookalike]);
    await expect(assertHwsStartupInvariants(ds)).rejects.toThrow(HwsStartupError);
    await expect(assertHwsStartupInvariants(ds)).rejects.toThrow(/schema-bound entity metadata refused: C21GuardLookalike is a BaseEntity/);
    expect(ds.query).not.toHaveBeenCalled();
  });

  it('the guard takes no switch argument any more (C4: the HWS off path is gone)', () => {
    expect(assertHwsStartupInvariants.length).toBe(1);
  });

  it('exports nothing that binds a manager by itself (the warm-up only builds metadata)', () => {
    expect(boundSchemaOf(undefined)).toBeNull();
  });
});
