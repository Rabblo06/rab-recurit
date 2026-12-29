/**
 * OWNER-DB-ULTIMATE Part D: one WORKSPACE upgrade command of a release, run once per workspace schema by the workspace
 * command runner (workspace-command-runner.ts) and recorded per workspace in core.upgrade_migration. Twenty
 * (twentyhq/twenty @ eedb0a73): the workspace commands of `upgrade-version-command/<major-minor>/`, registered with a name
 * `<version>_<Class>_<timestamp>` (`engine/core-modules/upgrade/services/upgrade-command-registry.service.ts:135-158`) and
 * run by `workspace-command-runner.service.ts:106-153` (`runOnWorkspace`). Re-implemented, not copied.
 *
 * It replaces a Crewflow "workspace module" (workspace-schema-modules.ts, frozen at 20): new workspace DDL ships here, never
 * as a 21st module. Rules every workspace command must follow (D-RUNNER.md §4 / §5.3):
 *   - IDEMPOTENT: a crash leaves no logbook row (or the row is lost after COMMIT), so the command runs again; a FAILED step
 *     is rolled back whole (one transaction) and retried by the next start of its release or of a patch release of it, under
 *     its own step name (owner decision 2026-11-18). Audit 2026-11-18 of the registered 0.6.0 commands: StaffProfileMemberSelect
 *     (CREATE POLICY guarded by IF NOT EXISTS), DropWorkspaceCoreForeignKeys (DROP CONSTRAINT IF EXISTS) and SyncStandardObjects
 *     (plans nothing on a re-run) are each proven to re-run as a no-op (ws-staff-member-select, ws-core-fk-removal,
 *     standard-objects-catalog integration specs);
 *   - it touches ONLY its own workspace schema (`ctx.schemaName`): the runner refuses SQL naming another workspace schema,
 *     binds the tenant to this workspace (FORCE RLS), and rolls back any catalog change outside the schema;
 *   - it never ends, commits or re-binds the transaction, never changes the role or search_path (checked after it runs);
 *   - a STRUCTURAL command (DDL) declares `structure`: its level (previous + 1, from 21) and the expected fingerprint per
 *     PostgreSQL major. The same SQL must also be folded into core.provision_workspace (a core migration; owner SQL review),
 *     so new workspaces are built at the same structure. A command without `structure` must not change the structure: the
 *     post-step check compares against the workspace's current level.
 *   - it never touches core.upgrade_migration (the runner records the result).
 */
import type { Query } from '../upgrade-migration.service';

// Source guard (workspace-command-runner.spec.ts): files under upgrade-commands/ import only types and reach the database
// only through ctx.query (no connection object, no driver, no Nest providers).

export interface WorkspaceUpgradeCommandContext {
  /** The validated, derived schema `workspace_<32 hex>` of this workspace. */
  readonly schemaName: string;
  readonly workspaceId: string;
  readonly organisationId: string;
  /** Guarded query inside the runner's per-(workspace, command) transaction (tenant bound, search_path pg_catalog). */
  readonly query: Query;
  readonly log: (line: string) => void;
}

export interface WorkspaceStructureDeclaration {
  /** The structure level after this command (`core.workspace_schema_registry.module_version`): previous level + 1, ≥ 21. */
  readonly level: number;
  /** Expected `core.workspace_schema_fingerprint` after this command, per PostgreSQL major (16, 17, 18). */
  readonly fingerprints: Readonly<Partial<Record<16 | 17 | 18, string>>>;
  /**
   * The `db:provision_workspace@<Migration>` literal of the owner-reviewed core migration that re-creates
   * core.provision_workspace over the template through this level (D-RUNNER.md §5.3). The compatibility gates map it to
   * this level; without it the SQL provisioner is reported "behind" and the API / Worker refuse to start.
   */
  readonly provisionFunctionLiteral?: string;
  /**
   * D6: the command DROPS (or drop-and-recreates) objects: a schema, relation, constraint, policy, trigger, function, type or
   * rule. Only then does the runner take the full outside-object counts before the command (≈0.8 s per workspace at 1,000
   * workspaces); an undeclared drop is refused (UNDECLARED_DROP). Additive commands (ADD COLUMN, CREATE INDEX, CREATE
   * POLICY, ALTER …) leave it unset.
   */
  readonly mayDrop?: boolean;
}

/**
 * One index a STRUCTURAL command builds on an existing workspace with CREATE INDEX CONCURRENTLY (backend speed sweep SW-4/5/6,
 * owner-approved 2026-12-18). The runner builds it outside any transaction before the step's own transaction, so writes to the
 * table go on during the build; the command's transactional `sql` must also create it (when missing) for the provisioners.
 */
export interface WorkspaceConcurrentIndex {
  /** The index name: [a-z][a-z0-9_]{0,62}. */
  readonly name: string;
  /** The table it indexes, in the same workspace schema: [a-z][a-z0-9_]{0,62}. */
  readonly table: string;
  /**
   * Everything `pg_get_indexdef` prints after `CREATE INDEX <name> `, with the schema written once as `{schema}` (e.g.
   * `ON {schema}.shift USING btree (ends_at) WHERE (…)`). The build is `CREATE INDEX CONCURRENTLY IF NOT EXISTS <name>
   * <definition>` and the finished index must print exactly `CREATE INDEX <name> <definition>`. Never UNIQUE.
   */
  readonly definition: string;
}

export interface WorkspaceUpgradeCommand {
  readonly kind: 'workspace';
  /** Class-like name: [A-Za-z][A-Za-z0-9]*. */
  readonly name: string;
  /** 13-digit creation timestamp: the order inside its release (after the release's instance commands). */
  readonly timestamp: number;
  /** DDL for one schema (the name is validated and safe to inline). Either `sql` or `run`. */
  readonly sql?: (schemaName: string) => string;
  /** Data pre-check: a query returning one row `{ n }`; n > 0 refuses (nothing applied). */
  readonly precheck?: (schemaName: string) => string;
  /** Free-form body for data commands (bounded to its workspace by the runner's checks). */
  readonly run?: (ctx: WorkspaceUpgradeCommandContext) => Promise<void>;
  /** Present only for a command that changes the workspace structure. */
  readonly structure?: WorkspaceStructureDeclaration;
  /**
   * Indexes the runner builds CONCURRENTLY on an existing workspace before the step's transaction (structural commands only;
   * see WorkspaceConcurrentIndex). Built only when the workspace is one level below `structure.level`.
   */
  readonly concurrentIndexes?: readonly WorkspaceConcurrentIndex[];
  /**
   * Metadata engine M1 / E2: the command writes THIS workspace's rows of the metadata tables (core.object_metadata,
   * core.field_metadata, core.field_metadata_option, and core.workspace_metadata_state through its version trigger). Only then
   * the runner allows INSERT / UPDATE on exactly those tables (never DELETE) and proves every write stayed in this workspace
   * (workspace-command-runner.ts, metadata write check). Every other table outside the schema keeps the "no write" rule. A
   * command that sets it must write each metadata row at most once (one INSERT or one UPDATE).
   */
  readonly writesWorkspaceMetadata?: true;
}
