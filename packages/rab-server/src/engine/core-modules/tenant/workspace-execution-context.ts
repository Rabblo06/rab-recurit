import { Injectable } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';

import { JIT_OFF_SET_CONFIG } from '../../worker-shared/jit-off.constants';
import { AuthContext } from './auth-context.interface';
import { businessSearchPath, withBusinessSchema } from './business-tables';
import { SchemaResolverService, WorkspaceRoutingError } from './schema-resolver.service';
import { bindEntityManagerToSchema } from './schema-bound-entity-manager';

/**
 * One transaction-routing mechanism for workspace-scoped work (Hyper Workspace Phase 3, step 4).
 *
 * Inside ONE transaction, on ONE connection:
 *   1. bind rab.organisation_id, rab.workspace_id, rab.user_id, rab.role (transaction-local);
 *   2. resolve the trusted physical schema from the authoritative registry (SchemaResolverService);
 *   3. set search_path to EXACTLY that schema (transaction-local). Never 'workspace, core', never 'workspace, public'.
 *   4. run the callback with the transactional EntityManager (the only handle business code may use here).
 *
 * Everything is transaction-local, so nothing survives COMMIT, ROLLBACK or an error on a pooled connection.
 *
 * Cutover status: this mechanism is built and tested, but it is NOT yet used for normal business traffic. Business
 * entities still resolve through the DataSource default schema 'core' until the controlled cutover phase.
 */
@Injectable()
export class WorkspaceExecutionContext {
  constructor(
    private readonly dataSource: DataSource,
    private readonly schemaResolver: SchemaResolverService,
  ) {}

  run<T>(ctx: AuthContext, fn: (manager: EntityManager, schema: string) => Promise<T>): Promise<T> {
    if (!ctx.organisationId || !ctx.workspaceId || !ctx.userId || !ctx.role) {
      return Promise.reject(new WorkspaceRoutingError('missing-context'));
    }
    return this.dataSource.transaction(async (manager) => {
      await manager.query(
        // sql-injection-reviewed: the only interpolation is JIT_OFF_SET_CONFIG, a code constant (engine/worker-shared/jit-off.constants.ts); every value is a bound $n parameter.
        `SELECT set_config('rab.organisation_id', $1, true), set_config('rab.workspace_id', $2, true),
                set_config('rab.user_id', $3, true), set_config('rab.role', $4, true), ${JIT_OFF_SET_CONFIG}`,
        [ctx.organisationId, ctx.workspaceId, ctx.userId, ctx.role],
      );
      // Organisation context is bound above, so the registry's FORCE RLS can show the row to this organisation only.
      const schema = await this.schemaResolver.resolve(manager, ctx.workspaceId);
      // Exactly one schema. No core, no public, no pg_catalog listed here: catalog objects are always searched by Postgres.
      // C2-0: recorded for businessTables(manager) (validated) BEFORE set_config; '' instead under the test-only trap.
      return withBusinessSchema(manager, schema, ctx.workspaceId, async () => {
        await manager.query(`SELECT set_config('search_path', $1, true)`, [businessSearchPath(schema)]);
        // C2-1: entity metadata bound to the same (real) schema; businessTables() is recorded on that manager as well.
        const bound = await bindEntityManagerToSchema(manager, schema);
        return withBusinessSchema(bound, schema, ctx.workspaceId, () => fn(bound, schema));
      });
    });
  }
}
