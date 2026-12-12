/**
 * §75 extension (owner decision 2026-12-09): an ORGANISATION upgrade command, the per-organisation instance step. Every "add
 * a permission / grant / flag to existing roles or users" data step is one of these, never a migration loop and never one
 * blind SQL statement. Idea from Twenty's per-workspace backfill commands (a `runOnWorkspace` body driven by a workspace
 * iterator); re-implemented for organisations, nothing copied.
 *
 * A command declares only its per-organisation body. The runner (../organisation-command-runner.ts) owns everything else:
 *   - it enumerates organisations through core.worker_list_organisations (never `SELECT ... FROM core.organisation`, which is
 *     FORCE RLS and reads zero rows with no tenant bound);
 *   - it runs `runOnOrganisation` once per organisation, each in its OWN transaction (REPEATABLE READ; READ ONLY in a dry
 *     run), as crewflow (NOSUPERUSER NOBYPASSRLS, so every FORCE RLS policy applies), with search_path `pg_catalog, pg_temp`,
 *     lock_timeout 5 s, `rab.organisation_id` bound to that organisation and no workspace / user bound;
 *   - it refuses (rolls back) a write to any table not declared in `writes`, and a declared table that is not a tenant table
 *     under RLS for crewflow;
 *   - it records each organisation's result in core.upgrade_organisation_step: completed, or failed with a safe error class.
 *     A failed organisation is held back ON ITS OWN: every other organisation, the step itself and the workspace pass go on,
 *     and the next start retries only the held-back organisations;
 *   - it logs one line per organisation, and the operator's `upgrade --dry-run` runs the same body with `dryRun: true`.
 *
 * Rules for `runOnOrganisation` (in addition to upgrade-command.ts's):
 *   - IDEMPOTENT: skip what already exists (a re-run, and a retry after a failure, change nothing already done);
 *   - act on `ctx.organisationId` only, and repeat it as an explicit predicate in every statement (RLS is the second layer);
 *   - bind every value (`$n`); build no SQL from data;
 *   - when `ctx.dryRun` is true, write nothing (the transaction is READ ONLY anyway) and report what it WOULD change;
 *   - check its own post-condition and throw when it does not hold (the organisation is rolled back and held back);
 *   - never COMMIT, ROLLBACK, SET ROLE or change rab.* settings (the runner refuses the organisation if the role or the binding
 *     changed);
 *   - return a one-line summary with counts, keys and ids only, never row data (names, emails, pay).
 */
import type { Query } from '../upgrade-migration.service';
import type { UpgradeCommand } from './upgrade-command';

export interface OrganisationStepContext {
  /** The organisation's own transaction (see the header). */
  readonly query: Query;
  readonly organisationId: string;
  /** true: READ ONLY transaction, report what would change, write nothing. */
  readonly dryRun: boolean;
  /** `<version>_<Name>_<timestamp>`, the step's logbook name (usable as a marker value, e.g. `granted_by_step`). */
  readonly stepName: string;
}

export interface OrganisationStepResult {
  /** Rows changed in this organisation (in a dry run: rows that would change). */
  readonly changed: number;
  /** One short operator line: counts, keys, ids. Never row data. */
  readonly summary: string;
}

/** A refusal with a stable, safe class (recorded as the organisation's error_class; the message is only logged). */
export class OrganisationStepRefused extends Error {
  constructor(
    readonly errorClass: string,
    message: string,
  ) {
    super(message);
    this.name = 'OrganisationStepRefused';
  }
}

export interface OrganisationUpgradeCommand extends UpgradeCommand {
  readonly kind: 'organisation';
  /** The core tables (unqualified) this command may write. Anything else written is refused. */
  readonly writes: readonly string[];
  runOnOrganisation(ctx: OrganisationStepContext): Promise<OrganisationStepResult>;
}

export interface OrganisationCommandDefinition {
  /** Class-like name: [A-Za-z][A-Za-z0-9]*. */
  name: string;
  /** 13-digit creation timestamp: the order inside its release. */
  timestamp: number;
  writes: readonly string[];
  runOnOrganisation(ctx: OrganisationStepContext): Promise<OrganisationStepResult>;
}

/** Tables an organisation command may never declare: the upgrade's own state. */
const NEVER_WRITABLE = new Set(['upgrade_migration', 'upgrade_organisation_step', 'organisation', 'migrations']);
export const ERROR_CLASS_RE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

export class OrganisationCommandDefinitionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OrganisationCommandDefinitionError';
  }
}

/** Declares an organisation command (validated, frozen). This is the one way to make one. */
export function organisationCommand(def: OrganisationCommandDefinition): OrganisationUpgradeCommand {
  if (!/^[A-Za-z][A-Za-z0-9]{0,150}$/.test(def.name)) throw new OrganisationCommandDefinitionError(`organisation command: bad name ${JSON.stringify(def.name)}`);
  if (!Number.isInteger(def.timestamp) || String(def.timestamp).length !== 13) {
    throw new OrganisationCommandDefinitionError(`organisation command ${def.name}: the timestamp must be a 13-digit integer`);
  }
  if (!def.writes.length) throw new OrganisationCommandDefinitionError(`organisation command ${def.name}: declare the core tables it writes`);
  for (const table of def.writes) {
    if (!/^[a-z_][a-z0-9_]{0,62}$/.test(table)) throw new OrganisationCommandDefinitionError(`organisation command ${def.name}: bad table name ${JSON.stringify(table)} (unqualified core table)`);
    if (NEVER_WRITABLE.has(table)) throw new OrganisationCommandDefinitionError(`organisation command ${def.name}: core.${table} can never be written by an organisation command`);
  }
  if (new Set(def.writes).size !== def.writes.length) throw new OrganisationCommandDefinitionError(`organisation command ${def.name}: a table is declared twice`);
  const body = def.runOnOrganisation;
  return Object.freeze({
    kind: 'organisation' as const,
    name: def.name,
    timestamp: def.timestamp,
    writes: Object.freeze([...def.writes]),
    runOnOrganisation: (ctx: OrganisationStepContext) => body(ctx),
    // The instance runner never calls run() for an organisation command (it hands it to the organisation runner); a direct
    // call is a wiring bug and fails closed.
    run: async () => {
      throw new OrganisationCommandDefinitionError(`${def.name} is an organisation command: it runs only through the organisation command runner`);
    },
  });
}

export function isOrganisationCommand(command: UpgradeCommand): command is OrganisationUpgradeCommand {
  return (command as Partial<OrganisationUpgradeCommand>).kind === 'organisation';
}
