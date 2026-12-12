// sql-injection-reviewed-file: SQL definition and runner (upgrade engine). Every interpolation is a code constant (the page size); every value is a bind parameter. Reviewed 2026-12-09 (§75 extension, DRAFT for owner SQL review).
/**
 * §75 extension (owner decision 2026-12-09): the runner of ORGANISATION upgrade commands
 * (upgrade-commands/organisation-upgrade-command.ts), on the locked migration session. Twenty drives its per-workspace
 * backfills with a workspace iterator and a `runOnWorkspace` body; this is the same idea for organisations, re-implemented.
 *
 * One pass of one step:
 *   - preflight (structural; a failure fails the whole STEP like any failed instance command): track_counts on (the write check
 *     reads the per-transaction counters), and every declared table a core tenant table under RLS for crewflow;
 *   - mode 'full' (the step's logbook row is not completed): every organisation listed by core.worker_list_organisations whose
 *     latest attempt of the step is not completed; mode 'held-back' (the step is completed): only the organisations whose latest
 *     attempt FAILED;
 *   - per organisation, its OWN transaction (orgTransaction below), then its result recorded in core.upgrade_organisation_step
 *     in a separate short transaction bound to that organisation (scope 'upgrade'; the insert policy also needs the lock);
 *   - a failed organisation is rolled back, logged with its safe class, recorded failed and HELD BACK: the pass goes on with
 *     the next organisation and never throws for it. Only a lost session or a failed state write ends the pass (throws).
 * A dry run (the operator's `upgrade --dry-run`) runs the same body in READ ONLY transactions that are rolled back, reads the
 * state in READ ONLY transactions, and records nothing.
 *
 * A crash mid-pass leaves the step's logbook row unwritten, so the next start runs the pass again in 'full' mode, skipping the
 * organisations already completed (their rows were committed one by one).
 */
import {
  ERROR_CLASS_RE,
  isOrganisationCommand,
  OrganisationStepRefused,
  OrganisationStepResult,
  OrganisationUpgradeCommand,
} from './upgrade-commands/organisation-upgrade-command';
import type { UpgradeCommand } from './upgrade-commands/upgrade-command';
import { isLastAttemptCompleted, Query, UpgradeSession, simpleProtocolQuery } from './upgrade-migration.service';
import { commandsForVersion, commandStepName } from './upgrade-sequence';

/** The organisation list page size; ORG_LIST_SQL carries the same value as a literal (a spec keeps them equal). */
export const ORG_LIST_PAGE = 100;

export const ORG_LIST_SQL = `SELECT l.organisation_id::text AS id FROM core.worker_list_organisations($1::uuid, 100) l`;

/** Latest attempt per organisation of a step, for the listed organisations (scope upgrade | status, no organisation bound). */
export const ORG_STATE_LATEST_SQL = `SELECT DISTINCT ON (s.organisation_id) s.organisation_id::text AS organisation_id, s.status, s.attempt
  FROM core.upgrade_organisation_step s
 WHERE s.name = $1 AND s.organisation_id = ANY ($2::uuid[])
 ORDER BY s.organisation_id, s.attempt DESC`;

/** The organisations held back by a step: latest attempt failed (scope upgrade | status, no organisation bound). */
export const ORG_HELD_BACK_SQL = `SELECT x.organisation_id::text AS organisation_id, x.attempt
  FROM (SELECT DISTINCT ON (s.organisation_id) s.organisation_id, s.status, s.attempt
          FROM core.upgrade_organisation_step s
         WHERE s.name = $1
         ORDER BY s.organisation_id, s.attempt DESC) x
 WHERE x.status = 'failed'
 ORDER BY x.organisation_id`;

/** One organisation's result (scope 'upgrade', THAT organisation bound, migration lock held). */
export const ORG_STATE_RECORD_SQL = `INSERT INTO core.upgrade_organisation_step (name, organisation_id, status, attempt, executed_by_version, error_class, forced)
SELECT $1, $2::uuid, $3, pg_catalog.count(*)::int + 1, $4, $5, $6
  FROM core.upgrade_organisation_step s
 WHERE s.name = $1 AND s.organisation_id = $2::uuid
RETURNING attempt`;

export const ORG_SCOPE_BIND_SQL = `SELECT pg_catalog.set_config('rab.upgrade_scope', $1, true),
       pg_catalog.set_config('rab.organisation_id', $2, true),
       pg_catalog.set_config('rab.workspace_id', '', true),
       pg_catalog.set_config('rab.user_id', '', true)`;

export const ORG_SCOPE_CHECK_SQL = `SELECT pg_catalog.pg_backend_pid() AS pid, COALESCE(pg_catalog.current_setting('rab.upgrade_scope', true), '') AS scope`;

/** Preflight: the per-transaction write counters are on, and each declared table is a core tenant table under RLS for crewflow. */
export const ORG_TRACK_COUNTS_SQL = `SELECT pg_catalog.current_setting('track_counts') AS track_counts`;
export const ORG_DECLARED_TABLES_SQL = `SELECT t.name,
       c.oid IS NOT NULL AS present,
       COALESCE(c.relrowsecurity, false) AS rls,
       COALESCE(c.relforcerowsecurity, false) AS forced,
       COALESCE(pg_catalog.pg_get_userbyid(c.relowner)::text, '') AS owner,
       EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a
                WHERE a.attrelid = c.oid AND a.attname = 'organisation_id' AND a.attnum > 0 AND NOT a.attisdropped) AS tenant
  FROM pg_catalog.unnest($1::text[]) AS t(name)
  LEFT JOIN pg_catalog.pg_class c ON c.oid = pg_catalog.to_regclass('core.' || t.name)`;

/** The organisation's transaction. */
export const ORG_ROLE_CHECK_SQL = `SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'crewflow')
       AND pg_catalog.pg_has_role(current_user, 'crewflow', 'SET') AS can_set`;
export const ORG_SET_ROLE_SQL = `SELECT pg_catalog.set_config('role', 'crewflow', true)`;
export const ORG_WHO_SQL = `SELECT current_user::text AS who, r.rolsuper AS su, r.rolbypassrls AS bypass FROM pg_catalog.pg_roles r WHERE r.rolname = current_user`;
export const ORG_BIND_SQL = `SELECT pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true),
       pg_catalog.set_config('lock_timeout', '5s', true),
       pg_catalog.set_config('rab.upgrade_scope', '', true),
       pg_catalog.set_config('rab.organisation_id', $1, true),
       pg_catalog.set_config('rab.workspace_id', '', true),
       pg_catalog.set_config('rab.user_id', '', true)`;
/** After the body: still crewflow, still this organisation, nothing else bound (a COMMIT or SET ROLE in the body shows here). */
export const ORG_TRIPWIRE_SQL = `SELECT current_user::text AS who,
       COALESCE(pg_catalog.current_setting('rab.organisation_id', true), '') AS org,
       COALESCE(pg_catalog.current_setting('rab.workspace_id', true), '') AS ws,
       COALESCE(pg_catalog.current_setting('rab.user_id', true), '') AS uid`;
/**
 * §78a (owner-approved 2026-12-10): the backend's pending write counters per table (triggers included). They also hold earlier,
 * already committed transactions of this session that the statistics system has not flushed yet (it flushes only while idle,
 * outside a transaction, every few seconds), so the runner reads them twice inside the organisation's transaction, before and
 * after the body, and compares (writesDuring): nothing is flushed inside a transaction, so the growth is this transaction's own.
 */
export const ORG_WRITES_SQL = `SELECT s.schemaname::text || '.' || s.relname::text AS t, (s.n_tup_ins + s.n_tup_upd + s.n_tup_del)::text AS n
  FROM pg_catalog.pg_stat_xact_user_tables s
 WHERE s.n_tup_ins + s.n_tup_upd + s.n_tup_del > 0
 ORDER BY 1`;

export interface OrganisationPassOptions {
  codeVersion: string;
  /** The step's logbook name `<version>_<Name>_<timestamp>`. */
  stepName: string;
  /** 'full': every organisation not completed; 'held-back': only those whose latest attempt failed. */
  mode: 'full' | 'held-back';
  dryRun: boolean;
  /** Recorded on each row (an `upgrade --force` run, or a step a forced start moved past its release). */
  forced: boolean;
  log: (line: string) => void;
  /** Test seam (integration specs): only these organisations. */
  organisationIds?: readonly string[];
}

export interface OrganisationFailure {
  organisationId: string;
  errorClass: string;
  /** The recorded attempt (null in a dry run). */
  attempt: number | null;
}

export interface OrganisationStepReport {
  step: string;
  mode: 'full' | 'held-back';
  dryRun: boolean;
  visited: number;
  completed: number;
  /** Rows changed (dry run: would change) over every completed organisation. */
  changed: number;
  failed: OrganisationFailure[];
}

/** A structural refusal of the whole pass (not one organisation's failure). */
export class OrganisationPassError extends Error {
  constructor(
    readonly errorClass: string,
    message: string,
  ) {
    super(message);
    this.name = 'OrganisationPassError';
  }
}

/** A safe class for an error: our own refusal class, the SQLSTATE, or the error name; never the message. */
export function organisationErrorClass(error: unknown): string {
  if (error instanceof OrganisationStepRefused && ERROR_CLASS_RE.test(error.errorClass)) return error.errorClass;
  const code = (error as { code?: unknown })?.code;
  if (code === '55P03') return 'LOCK_TIMEOUT';
  if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) return `SQLSTATE_${code}`;
  if (error instanceof Error && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(error.name)) return error.name;
  return 'INTERNAL';
}

/** The connection is gone: no later organisation can run, so the pass ends here. */
export function sessionLost(error: unknown): boolean {
  const code = (error as { code?: unknown })?.code;
  if (typeof code === 'string' && (code.startsWith('08') || code === '57P01' || code === '57P02' || code === '57P03')) return true;
  const message = error instanceof Error ? error.message : '';
  return /Connection terminated|Client has encountered a connection error|not queryable|ECONNRESET/i.test(message);
}

/**
 * Pure: the rows of a statement, whatever session ran it. TypeORM's QueryRunner (the locked start's session) returns
 * `[rows, rowCount]` for an UPDATE or DELETE and the rows for everything else; a pg client always returns the rows. A row is
 * an object, never an array, so the pair is unambiguous. Organisation bodies always get plain rows.
 */
export function statementRows(result: unknown[]): unknown[] {
  return result.length === 2 && Array.isArray(result[0]) && typeof result[1] === 'number' ? (result[0] as unknown[]) : result;
}

/** Pure (§78a): the tables whose pending write counter grew between two ORG_WRITES_SQL reads of one transaction. */
export function writesDuring(before: ReadonlyArray<{ t: string; n: string | number }>, after: ReadonlyArray<{ t: string; n: string | number }>): string[] {
  const was = new Map(before.map((r) => [r.t, BigInt(r.n)]));
  return after.filter((r) => BigInt(r.n) > (was.get(r.t) ?? 0n)).map((r) => r.t);
}

/** Pure: why the tables written by an organisation's transaction are not all declared (empty = they are). */
export function undeclaredWrites(written: readonly string[], declared: readonly string[]): string[] {
  const allowed = new Set(declared.map((t) => `core.${t}`));
  return written.filter((t) => !allowed.has(t));
}

/** Pure: why a declared table cannot confine crewflow's writes to the bound organisation (empty = it can). */
export function declaredTableProblems(
  rows: ReadonlyArray<{ name: string; present: boolean; rls: boolean; forced: boolean; owner: string; tenant: boolean }>,
): string[] {
  const problems: string[] = [];
  for (const r of rows) {
    if (!r.present) problems.push(`core.${r.name} does not exist`);
    else if (!r.tenant) problems.push(`core.${r.name} has no organisation_id`);
    else if (!r.rls) problems.push(`core.${r.name} has no row-level security`);
    // crewflow is exempt from its OWN table's policies unless FORCE is set.
    else if (r.owner === 'crewflow' && !r.forced) problems.push(`core.${r.name} is owned by crewflow without FORCE ROW LEVEL SECURITY`);
  }
  return problems;
}

const first = <T>(rows: unknown[]): T | undefined => rows[0] as T | undefined;

async function assertOutsideTransaction(session: UpgradeSession): Promise<void> {
  const [pre] = (await simpleProtocolQuery(session.query, `SELECT pg_catalog.txid_current_if_assigned() IS NULL AS free, pg_catalog.transaction_timestamp() = pg_catalog.statement_timestamp() AS fresh`)) as Array<{
    free: boolean;
    fresh: boolean;
  }>;
  if (!pre || pre.free !== true || pre.fresh !== true) {
    throw new OrganisationPassError('SESSION_IN_TRANSACTION', 'the organisation runner needs the dedicated migration session outside any transaction. Refusing.');
  }
}

/**
 * A short state transaction: scope `scope`, organisation `organisationId` bound ('' = none). READ ONLY when `readOnly`
 * (every read, and every statement of a dry run). Stays on one backend (checked before COMMIT).
 */
export async function withOrganisationScope<T>(
  session: UpgradeSession,
  input: { scope: 'upgrade' | 'status'; organisationId: string; readOnly: boolean },
  fn: (q: Query) => Promise<T>,
): Promise<T> {
  const q = session.query;
  await assertOutsideTransaction(session);
  const [{ pid }] = (await q('SELECT pg_catalog.pg_backend_pid() AS pid')) as Array<{ pid: number }>;
  await q(input.readOnly ? 'BEGIN READ ONLY' : 'BEGIN');
  try {
    await q(ORG_SCOPE_BIND_SQL, [input.scope, input.organisationId]);
    const result = await fn(q);
    const post = first<{ pid: number; scope: string }>(await q(ORG_SCOPE_CHECK_SQL));
    if (!post || Number(post.pid) !== Number(pid) || post.scope !== input.scope) {
      throw new OrganisationPassError('SESSION_CHANGED', 'the state transaction did not stay on one backend. Rolled back; refusing.');
    }
    await q(input.readOnly ? 'ROLLBACK' : 'COMMIT');
    return result;
  } catch (error) {
    await q('ROLLBACK').catch(() => undefined);
    throw error;
  }
}

/** Whether an organisation command's step left any organisation held back (read only, no organisation bound). */
export async function heldBackOrganisations(session: UpgradeSession, stepName: string): Promise<Array<{ organisationId: string; attempt: number }>> {
  const rows = (await withOrganisationScope(session, { scope: 'status', organisationId: '', readOnly: true }, (q) => q(ORG_HELD_BACK_SQL, [stepName]))) as Array<{
    organisation_id: string;
    attempt: number;
  }>;
  return rows.map((r) => ({ organisationId: r.organisation_id, attempt: Number(r.attempt) }));
}

/** The organisations a pass visits, in id order. */
async function organisationsToVisit(session: UpgradeSession, opts: OrganisationPassOptions): Promise<string[]> {
  const only = opts.organisationIds ? new Set(opts.organisationIds) : null;
  if (opts.mode === 'held-back') {
    return (await heldBackOrganisations(session, opts.stepName)).map((h) => h.organisationId).filter((id) => !only || only.has(id));
  }
  const out: string[] = [];
  let after: string | null = null;
  for (;;) {
    const page: string[] = ((await session.query(ORG_LIST_SQL, [after])) as Array<{ id: string }>).map((r) => r.id);
    if (page.length) {
      const latest = (await withOrganisationScope(session, { scope: 'status', organisationId: '', readOnly: true }, (q) =>
        q(ORG_STATE_LATEST_SQL, [opts.stepName, page]),
      )) as Array<{ organisation_id: string; status: string }>;
      const done = new Set(latest.filter((r) => r.status === 'completed').map((r) => r.organisation_id));
      for (const id of page) if (!done.has(id) && (!only || only.has(id))) out.push(id);
    }
    if (page.length < ORG_LIST_PAGE) break;
    after = page[page.length - 1]!;
  }
  return out;
}

/** The organisation's own transaction around the command's body (see organisation-upgrade-command.ts). */
async function orgTransaction(session: UpgradeSession, command: OrganisationUpgradeCommand, organisationId: string, opts: OrganisationPassOptions): Promise<OrganisationStepResult> {
  const q = session.query;
  await assertOutsideTransaction(session);
  await q(opts.dryRun ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN ISOLATION LEVEL REPEATABLE READ');
  try {
    if (first<{ can_set: boolean }>(await q(ORG_ROLE_CHECK_SQL))?.can_set) await q(ORG_SET_ROLE_SQL);
    const who = first<{ who: string; su: boolean; bypass: boolean }>(await q(ORG_WHO_SQL));
    if (who?.who !== 'crewflow' || who.su !== false || who.bypass !== false) {
      throw new OrganisationStepRefused('NO_MIGRATION_ROLE', 'the organisation step must run as crewflow (NOSUPERUSER NOBYPASSRLS)');
    }
    await q(ORG_BIND_SQL, [organisationId]);
    const pending = (await q(ORG_WRITES_SQL)) as Array<{ t: string; n: string }>;
    const bodyQuery: Query = async (sql, parameters) => statementRows(await q(sql, parameters));
    const result = await command.runOnOrganisation({ query: bodyQuery, organisationId, dryRun: opts.dryRun, stepName: opts.stepName });
    if (!result || !Number.isInteger(result.changed) || result.changed < 0 || typeof result.summary !== 'string') {
      throw new OrganisationStepRefused('BAD_RESULT', 'the organisation step returned no { changed, summary }');
    }
    const after = first<{ who: string; org: string; ws: string; uid: string }>(await q(ORG_TRIPWIRE_SQL));
    if (after?.who !== 'crewflow' || after.org !== organisationId || after.ws !== '' || after.uid !== '') {
      throw new OrganisationStepRefused('TRANSACTION_ESCAPED', 'the organisation step changed its role or binding (or ended the transaction)');
    }
    const written = writesDuring(pending, (await q(ORG_WRITES_SQL)) as Array<{ t: string; n: string }>);
    if (opts.dryRun && written.length) throw new OrganisationStepRefused('DRY_RUN_WROTE', `the dry run wrote ${written.join(', ')}`);
    const undeclared = undeclaredWrites(written, command.writes);
    if (undeclared.length) throw new OrganisationStepRefused('UNDECLARED_WRITE', `the organisation step wrote undeclared table(s) ${undeclared.join(', ')}`);
    await q(opts.dryRun ? 'ROLLBACK' : 'COMMIT');
    return { changed: result.changed, summary: result.summary.replace(/[\r\n]+/g, ' ').slice(0, 400) };
  } catch (error) {
    await q('ROLLBACK').catch(() => undefined);
    throw error;
  }
}

async function recordOrganisation(
  session: UpgradeSession,
  opts: OrganisationPassOptions,
  organisationId: string,
  status: 'completed' | 'failed',
  errorClass: string | null,
): Promise<number> {
  return withOrganisationScope(session, { scope: 'upgrade', organisationId, readOnly: false }, async (q) => {
    const row = first<{ attempt: number }>(await q(ORG_STATE_RECORD_SQL, [opts.stepName, organisationId, status, opts.codeVersion, errorClass, opts.forced]));
    return Number(row!.attempt);
  });
}

/**
 * One pass of an organisation command. Never throws for one organisation (held back instead); throws OrganisationPassError
 * for a structural refusal, and rethrows a lost session or a failed state write.
 */
export async function runOrganisationStep(session: UpgradeSession, command: OrganisationUpgradeCommand, opts: OrganisationPassOptions): Promise<OrganisationStepReport> {
  const tag = `upgrade ${opts.stepName}${opts.dryRun ? ' [dry run, nothing written]' : ''}${opts.mode === 'held-back' ? ' (held-back organisations)' : ''}`;
  const report: OrganisationStepReport = { step: opts.stepName, mode: opts.mode, dryRun: opts.dryRun, visited: 0, completed: 0, changed: 0, failed: [] };
  await assertOutsideTransaction(session);
  if (first<{ track_counts: string }>(await session.query(ORG_TRACK_COUNTS_SQL))?.track_counts !== 'on') {
    throw new OrganisationPassError('TRACK_COUNTS_OFF', `${opts.stepName}: track_counts is off, so the write check cannot run. Refusing.`);
  }
  const tables = (await session.query(ORG_DECLARED_TABLES_SQL, [[...command.writes]])) as Parameters<typeof declaredTableProblems>[0];
  const problems = declaredTableProblems(tables);
  if (problems.length) throw new OrganisationPassError('DECLARED_TABLE_NOT_TENANT', `${opts.stepName}: ${problems.join('; ')}. Refusing.`);

  const ids = await organisationsToVisit(session, opts);
  for (const organisationId of ids) {
    report.visited += 1;
    let result: OrganisationStepResult;
    try {
      result = await orgTransaction(session, command, organisationId, opts);
    } catch (error) {
      if (sessionLost(error)) throw error;
      const errorClass = organisationErrorClass(error);
      let attempt: number | null = null;
      if (!opts.dryRun) {
        try {
          attempt = await recordOrganisation(session, opts, organisationId, 'failed', errorClass);
        } catch (recordError) {
          // The organisation was deleted meanwhile (FK): nothing left to hold back.
          if ((recordError as { code?: unknown })?.code === '23503') {
            opts.log(`${tag}: organisation ${organisationId} no longer exists; skipped`);
            continue;
          }
          throw recordError;
        }
      }
      report.failed.push({ organisationId, errorClass, attempt });
      opts.log(
        `${tag}: ERROR: organisation ${organisationId} ${errorClass}${attempt !== null ? ` (attempt ${attempt})` : ''}: rolled back${opts.dryRun ? '' : ', held back; the next start retries only this organisation'}`,
      );
      continue;
    }
    if (!opts.dryRun) {
      try {
        await recordOrganisation(session, opts, organisationId, 'completed', null);
      } catch (recordError) {
        if ((recordError as { code?: unknown })?.code === '23503') {
          opts.log(`${tag}: organisation ${organisationId} no longer exists; skipped`);
          continue;
        }
        throw recordError;
      }
    }
    report.completed += 1;
    report.changed += result.changed;
    opts.log(`${tag}: organisation ${organisationId}: ${result.summary}`);
  }
  opts.log(
    `${tag}: ${report.visited} organisation(s) visited, ${report.completed} ${opts.dryRun ? 'checked' : 'completed'}, ${report.changed} row(s) ${opts.dryRun ? 'would change' : 'changed'}, ${report.failed.length} ${opts.dryRun ? 'failed' : 'held back'}`,
  );
  return report;
}

/**
 * The operator's `upgrade --dry-run`: every organisation step a start would run now (a step whose logbook row is not completed:
 * every organisation not completed; a completed step: its held-back organisations), each organisation in a READ ONLY
 * transaction that is rolled back, printing per organisation what would change. Reads the logbook and the state in READ ONLY
 * transactions; writes nothing anywhere. Never throws for one organisation.
 */
export async function dryRunOrganisationSteps(
  session: UpgradeSession,
  input: { codeVersion: string; versions: readonly string[]; registry: Readonly<Record<string, readonly UpgradeCommand[]>>; log: (line: string) => void },
): Promise<OrganisationStepReport[]> {
  const reports: OrganisationStepReport[] = [];
  const seen = new Set<string>();
  for (const version of input.versions) {
    for (const command of commandsForVersion(version, input.registry)) {
      if (!isOrganisationCommand(command)) continue;
      const stepName = commandStepName(version, command);
      if (seen.has(stepName)) continue;
      seen.add(stepName);
      const done = await withOrganisationScope(session, { scope: 'status', organisationId: '', readOnly: true }, (q) => isLastAttemptCompleted(q, { name: stepName, workspaceId: null }));
      if (done && !(await heldBackOrganisations(session, stepName)).length) {
        input.log(`upgrade ${stepName} [dry run]: completed, no organisation held back; nothing to do`);
        continue;
      }
      reports.push(
        await runOrganisationStep(session, command, { codeVersion: input.codeVersion, stepName, mode: done ? 'held-back' : 'full', dryRun: true, forced: false, log: input.log }),
      );
    }
  }
  if (!seen.size) input.log('upgrade [dry run]: this code has no organisation step');
  return reports;
}
