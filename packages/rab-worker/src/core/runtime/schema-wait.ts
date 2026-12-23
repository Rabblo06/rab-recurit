import { checkSchemaCompatibility } from '@rab/server/database/boot-checks/database-boot-gates';
import type { SchemaCompatibilityAssessment } from '@rab/server/database/boot-checks/schema-compatibility';
import { classifyDatabase, readCatalogFacts } from '@rab/server/database/owner-login/install-state';

/**
 * Owner-login architecture (M0 §7, M0-D: "a bounded wait on schema current"): the Worker NEVER migrates; the API's start
 * (or the release step) does. A Worker that starts while the migration is still running would see pending migrations, and
 * the boot gate refuses that, so before the boot gates the Worker WAITS — bounded — while the ONLY finding is "pending":
 * migrations this code expects that are not applied yet. Anything else (an unreadable ledger, an unknown or interleaved
 * migration, a workspace above this code, a timeout) is not a wait: it is refused exactly as before.
 *
 *   CREWFLOW_WORKER_SCHEMA_WAIT_SECONDS  whole seconds 0..3600, default 900 (a fresh install's full chain plus margin).
 *                                        0 = no wait (refuse at once on pending, the previous behaviour).
 */
export const SCHEMA_WAIT_SECONDS_ENV = 'CREWFLOW_WORKER_SCHEMA_WAIT_SECONDS';
export const SCHEMA_WAIT_SECONDS_DEFAULT = 900;
export const SCHEMA_WAIT_SECONDS_MAX = 3600;
export const SCHEMA_WAIT_POLL_MS = 10_000;

export class SchemaWaitConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SchemaWaitConfigError';
  }
}

/**
 * Migrations still pending when the bounded wait ended (CREWFLOW_WORKER_SCHEMA_WAIT_SECONDS, 0 in production compose). Not a
 * schema decision: the API's start or the release step has not finished migrating yet. The Worker's start-up (idle-quiet D,
 * boot-supervisor.ts) keeps waiting for it in-process, at its 60 s backoff, instead of exiting into a restart loop; every
 * other schema finding (ahead, interleaved, unknown, unreadable) stays a refusal.
 */
export class SchemaPendingTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SchemaPendingTimeoutError';
  }
}

export function resolveSchemaWaitMs(env: Record<string, string | undefined>): number {
  const raw = env[SCHEMA_WAIT_SECONDS_ENV];
  if (raw === undefined || raw === '') return SCHEMA_WAIT_SECONDS_DEFAULT * 1000;
  if (!/^\d+$/.test(raw) || Number(raw) > SCHEMA_WAIT_SECONDS_MAX) {
    throw new SchemaWaitConfigError(
      `${SCHEMA_WAIT_SECONDS_ENV} must be a whole number of seconds from 0 to ${SCHEMA_WAIT_SECONDS_MAX} (unset = ${SCHEMA_WAIT_SECONDS_DEFAULT}). Refusing to start.`,
    );
  }
  return Number(raw) * 1000;
}

/**
 * BUG-020 (owner decision 2026-12-23): a Worker started on a database that is still EMPTY — db-setup has stored the
 * crewflow_owner login, the API's start has not created the schema yet — used to read "the migration ledger could not be
 * read (SQLSTATE 42P01)" and refuse, then sit in the refusal hold for good. It now waits for that, and ONLY that, for a hard
 * total time limit, then refuses exactly as before with one log line naming the limit.
 *
 *   CREWFLOW_WORKER_EMPTY_DB_WAIT_SECONDS  whole seconds 0..600, default 600. It can only shorten the wait: 600 is the
 *                                          ceiling, 0 = no wait (refuse at once, the previous behaviour).
 *
 * "Still empty" is exactly: the ledger read failed with SQLSTATE 42P01 (isLedgerAbsentError) AND the install-state
 * classifier, run right after on the same connection, says EMPTY (no `core` schema, nothing foreign) or BOOTSTRAP-PARTIAL
 * (`core` owned by rab_owner with no relation, no ledger: the API's bootstrap committed, its chain not yet). Anything else —
 * a ledger that exists but cannot be read (42501 or any other SQLSTATE), a foreign database, a ledger with holes, unknown
 * or newer names, a classifier error — stays a refusal.
 */
export const EMPTY_DB_WAIT_SECONDS_ENV = 'CREWFLOW_WORKER_EMPTY_DB_WAIT_SECONDS';
export const EMPTY_DB_WAIT_SECONDS_DEFAULT = 600;
export const EMPTY_DB_WAIT_SECONDS_MAX = 600;
/** How often the classifier may say "the ledger exists now" right after a 42P01 before that stops being a race (F1). */
export const LEDGER_APPEARED_RECHECKS = 3;

/** The empty-database wait reached its limit: a refusal (boot-supervisor REFUSAL_NAMES), the Worker is then held. */
export class EmptyDatabaseWaitExpiredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EmptyDatabaseWaitExpiredError';
  }
}

export function resolveEmptyDatabaseWaitMs(env: Record<string, string | undefined>): number {
  const raw = env[EMPTY_DB_WAIT_SECONDS_ENV];
  if (raw === undefined || raw === '') return EMPTY_DB_WAIT_SECONDS_DEFAULT * 1000;
  if (!/^\d+$/.test(raw) || Number(raw) > EMPTY_DB_WAIT_SECONDS_MAX) {
    throw new SchemaWaitConfigError(
      `${EMPTY_DB_WAIT_SECONDS_ENV} must be a whole number of seconds from 0 to ${EMPTY_DB_WAIT_SECONDS_MAX} (unset = ${EMPTY_DB_WAIT_SECONDS_DEFAULT}; it can only shorten the wait). Refusing to start.`,
    );
  }
  return Number(raw) * 1000;
}

/**
 * True only for the unreadable-ledger refusal readLedgerNames raises when `core.migrations` does not exist (42P01). Every
 * other unreadable-ledger refusal (permission denied, any other SQLSTATE, none) and every finding-carrying refusal is false.
 */
export function isLedgerAbsentError(error: unknown): boolean {
  if (!(error instanceof Error) || error.name !== 'SchemaCompatibilityError') return false;
  const e = error as Error & { gate?: unknown; findings?: unknown; ledgerSqlState?: unknown };
  return e.gate === 'pending-migrations' && Array.isArray(e.findings) && e.findings.length === 0 && e.ledgerSqlState === '42P01';
}

/** What the classifier says right after a 42P01 ledger read. */
export type EmptyDatabaseVerdict = 'empty' | 'ledger-present' | 'other';

/**
 * The install-state classifier (install-state.ts: the catalog-facts read the API's migration runner uses, CATALOG_FACTS_SQL,
 * pg_catalog only, read-only) mapped to the wait's three outcomes: a ledger exists now (created between the two reads) →
 * 'ledger-present', without reading it; otherwise classifyDatabase over no ledger: EMPTY / BOOTSTRAP-PARTIAL → 'empty',
 * anything else (FOREIGN) → 'other'. A read error is thrown unchanged.
 */
export async function classifyEmptyDatabase(query: WorkerSchemaQuery, expected: readonly string[]): Promise<EmptyDatabaseVerdict> {
  const facts = await readCatalogFacts(query);
  if (facts.hasLedger) return 'ledger-present';
  const { state } = classifyDatabase(facts, expected, []);
  return state === 'EMPTY' || state === 'BOOTSTRAP-PARTIAL' ? 'empty' : 'other';
}

/**
 * Shared across every re-run of the start-up step (main.ts module scope), so a re-run after a transient error or a refusal
 * hold never restarts the limit. `firstSeenAt` is set on the first "still empty" and never reset.
 */
export interface EmptyDatabaseClock {
  firstSeenAt: number | null;
}

export interface EmptyDatabaseWait {
  /** Total limit from the first "still empty" (resolveEmptyDatabaseWaitMs, > 0; pass no EmptyDatabaseWait for 0). */
  maxWaitMs: number;
  isEmpty: () => Promise<EmptyDatabaseVerdict>;
  clock: EmptyDatabaseClock;
}

/** True only for a schema-compatibility refusal whose every finding is "pending" (the migration is still running). */
export function isPendingOnly(error: unknown): boolean {
  if (!(error instanceof Error) || error.name !== 'SchemaCompatibilityError') return false;
  const findings = (error as Error & { findings?: unknown }).findings;
  return Array.isArray(findings) && findings.length > 0 && findings.every((f) => f === 'pending');
}

export interface SchemaWaitOptions {
  /** Resolves when the schema is compatible; rejects with SchemaCompatibilityError (or anything else) otherwise. */
  check: () => Promise<void>;
  maxWaitMs: number;
  pollMs?: number;
  log: (line: string) => void;
  /** Shutdown began: stop waiting (the caller exits). */
  shouldAbort?: () => boolean;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** BUG-020: wait, bounded, while the database is still empty. Absent = refuse at once (the previous behaviour). */
  emptyDatabase?: EmptyDatabaseWait;
}

export interface SchemaWaitResult {
  waitedMs: number;
  checks: number;
}

export async function waitForCompatibleSchema(options: SchemaWaitOptions): Promise<SchemaWaitResult> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const pollMs = options.pollMs ?? SCHEMA_WAIT_POLL_MS;
  const started = now();
  let checks = 0;
  let lastMessage: string | null = null;
  let ledgerAppeared = 0;
  for (;;) {
    checks += 1;
    try {
      await options.check();
      if (lastMessage !== null) options.log(`[worker-schema-wait] the schema is now compatible with this code after ${Math.round((now() - started) / 1000)} s; starting`);
      return { waitedMs: now() - started, checks };
    } catch (error) {
      const empty = options.emptyDatabase;
      if (empty && isLedgerAbsentError(error)) {
        const verdict = await empty.isEmpty();
        if (verdict === 'other') throw error;
        if (verdict === 'ledger-present') {
          // F1: the API created the ledger between the two reads. Check again at once; past the budget it is no race.
          ledgerAppeared += 1;
          if (ledgerAppeared > LEDGER_APPEARED_RECHECKS) throw error;
          continue;
        }
        const t = now();
        if (empty.clock.firstSeenAt === null) empty.clock.firstSeenAt = t;
        const waitedEmpty = t - empty.clock.firstSeenAt;
        const limitS = Math.round(empty.maxWaitMs / 1000);
        if (waitedEmpty >= empty.maxWaitMs) {
          throw new EmptyDatabaseWaitExpiredError(
            `[worker-schema-wait] refused: the database is still empty after ${Math.round(waitedEmpty / 1000)} s (${EMPTY_DB_WAIT_SECONDS_ENV} limit ${limitS} s): no migration ledger yet (empty or bootstrap-only database). The Worker never migrates: check that rab-api starts and migrates this database, then restart the Worker once rab-api is healthy.`,
          );
        }
        if (options.shouldAbort?.()) throw new Error('[worker-schema-wait] shutdown requested while waiting for the schema');
        const message = `no migration ledger yet (empty or bootstrap-only database); the Worker never migrates, waiting for rab-api to create the schema`;
        if (message !== lastMessage) options.log(`[worker-schema-wait] waiting (bounded, ${limitS} s in total): ${message}`);
        lastMessage = message;
        await sleep(Math.max(1, Math.min(pollMs, empty.maxWaitMs - waitedEmpty)));
        continue;
      }
      const waited = now() - started;
      if (!isPendingOnly(error)) throw error;
      if (waited + pollMs > options.maxWaitMs) {
        throw new SchemaPendingTimeoutError(
          `[worker-schema-wait] refused: migrations are still pending after ${Math.round(waited / 1000)} s (${SCHEMA_WAIT_SECONDS_ENV} limit ${Math.round(options.maxWaitMs / 1000)} s). The Worker never migrates: check the API start / release migration step. ${(error as Error).message}`,
        );
      }
      if (options.shouldAbort?.()) throw new Error('[worker-schema-wait] shutdown requested while waiting for the schema');
      const message = (error as Error).message;
      if (message !== lastMessage) options.log(`[worker-schema-wait] waiting (bounded, ${Math.round(options.maxWaitMs / 1000)} s): ${message}`);
      lastMessage = message;
      await sleep(pollMs);
    }
  }
}

/** A query on the Worker's own login (rows only). */
export type WorkerSchemaQuery = (sql: string, params?: unknown[]) => Promise<unknown[]>;

/**
 * ONE Worker schema check — the same call gate 7 makes for the Worker (database-boot-gates.ts). OWNER-DB-ULTIMATE Part B3:
 * any pending migration refuses (the C3 partly-upgraded relaxation described below is retired). Formerly: INCLUDING the C3 upgrade
 * evidence: `readUpgradeEvidence` (Agent 1's classifier CHAIN-PARTIAL + the physical fresh-install proof NOT fresh). Without it
 * `workerRelaxed` is always false and, after a failed upgrade, the wait refused the Worker that gate 7 would have started
 * (O3 T8a-WORKER, owner decision 2026-11-05 "the Worker starts too, like Twenty"). With it, an in-order pending tail on a
 * stopped UPGRADE passes (its warning is returned in the assessment; gate 7 logs the one partly-upgraded WARNING); an
 * out-of-order or interleaved ledger, a ledger ahead of a provisioner, and a first install (EMPTY, BOOTSTRAP-PARTIAL,
 * fresh CHAIN-PARTIAL, no evidence) still refuse exactly as before.
 */
export function checkWorkerSchema(query: WorkerSchemaQuery, options: { expected: readonly string[]; production: boolean }): Promise<SchemaCompatibilityAssessment> {
  return checkSchemaCompatibility(query, {
    process: 'worker',
    production: options.production,
    expected: options.expected,
    label: 'worker process',
  });
}

/** The Worker's bounded wait (waitForCompatibleSchema) over `checkWorkerSchema`. Main.ts runs it on its own boot connection. */
export async function waitForWorkerSchemaOn(
  query: WorkerSchemaQuery,
  options: { expected: readonly string[]; production: boolean; emptyDatabaseWait?: { maxWaitMs: number; clock: EmptyDatabaseClock } } & Omit<
    SchemaWaitOptions,
    'check' | 'emptyDatabase'
  >,
): Promise<SchemaWaitResult & { assessment: SchemaCompatibilityAssessment | null }> {
  let assessment: SchemaCompatibilityAssessment | null = null;
  const { expected, production, emptyDatabaseWait, ...wait } = options;
  // F4: a limit of 0 is no wait at all — the classifier is never called.
  const emptyDatabase: EmptyDatabaseWait | undefined =
    emptyDatabaseWait && emptyDatabaseWait.maxWaitMs > 0
      ? { maxWaitMs: emptyDatabaseWait.maxWaitMs, clock: emptyDatabaseWait.clock, isEmpty: () => classifyEmptyDatabase(query, expected) }
      : undefined;
  const result = await waitForCompatibleSchema({
    ...wait,
    emptyDatabase,
    check: async () => {
      assessment = await checkWorkerSchema(query, { expected, production });
    },
  });
  return { ...result, assessment };
}
