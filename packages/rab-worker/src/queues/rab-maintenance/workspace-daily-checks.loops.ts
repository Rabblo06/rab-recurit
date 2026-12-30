import type { Client, ClientConfig } from 'pg';

import { ClusterIntervalLease, clusterLeasedLoop } from '../../core/scheduler/cluster-interval-lease';
import { WorkerRuntime } from '../../core/runtime/worker-runtime';
import { runWorkspaceCoreOrphanCycle } from './workspace-core-orphans.job';
import { runWorkspaceSchemaDriftCycle } from './workspace-schema-drift.job';

/**
 * The Worker's two daily, report-only workspace checks: schema drift and core orphans. Part C4 (owner decision 2026-12-11):
 * a workspace schema is built only on the server, inside its owner's own create request (core.provision_workspace), and a
 * FAILED or stranded workspace is retried only by its owner (the same idempotent POST). The Worker's provisioning cycle, its
 * API wake, safety sweep, cached schema check and WORKSPACE_PROVISIONER_INTERVAL_SECONDS are gone; these two loops moved
 * here from workspace-provisioning.loops.ts UNCHANGED:
 *   - each cycle opens its own short-lived connection that acts as `crewflow` (`actAsProvisioningRole`, SET ROLE, verified)
 *     on the owner login, and ends it;
 *   - XR-12: each runs once per interval for the whole cluster, behind a Redis lease (`clusterLeasedLoop`), not at every
 *     Worker start and not once per replica;
 *   - a PostgreSQL major the process cannot use raises one ALERT line (`alertOnMajorMismatch`).
 * The start-up identity gate stays: before any loop is registered, the same session-affinity probe runs, then one
 * short-lived session runs `actAsProvisioningRole`, so a login that cannot act as crewflow is refused at start-up
 * (ProvisioningIdentityError), as the provisioning boot step did, not at the first daily run.
 * The daily, read-only stuck-workspace signal is workspace-setup-health.job.ts (a SCAN_JOBS entry, unchanged).
 */
export const WORKSPACE_SCHEMA_DRIFT_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** Part D 0a: the report-only orphan check of the dropped workspace → core references, daily like the drift check. */
export const WORKSPACE_CORE_ORPHAN_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** XR-12: the cluster lease names (Redis `rab:worker:lease:<name>`) of the two daily loops. */
export const WORKSPACE_SCHEMA_DRIFT_LEASE = 'workspace-schema-drift';
export const WORKSPACE_CORE_ORPHAN_LEASE = 'workspace-core-orphans';
export const PROVISIONING_ROLE = 'crewflow';

export class ProvisioningIdentityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProvisioningIdentityError';
  }
}

/**
 * Owner-login architecture: the daily-check sessions act as `crewflow` (the schema-template owner), via `SET ROLE` on their
 * own dedicated, non-pooled connection. Already crewflow, or the bootstrap superuser (tests, local setup): unchanged. A
 * login that cannot SET crewflow is refused.
 *
 * SECURITY TRADE-OFF (owner-login, recorded for review): a session-level `SET ROLE` can be undone by `RESET ROLE` on the
 * same session. This connection executes only fixed statements (no request input ever reaches it), it is never returned to
 * a pool, and it is opened per cycle and ended after it. The owner login could act as crewflow anyway (it holds SET on it,
 * M0 §3.1); this narrows what the session can do, it is not a privilege boundary.
 */
export async function actAsProvisioningRole(client: Pick<Client, 'query'>): Promise<'unchanged' | 'set-role'> {
  const { rows } = await client.query<{ who: string; superuser: boolean; can_set: boolean }>(
    // sql-injection-reviewed: PROVISIONING_ROLE is the module constant 'crewflow'; no request or row data reaches this statement.
    `SELECT current_user::text AS who,
            coalesce((SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname = current_user), false) AS superuser,
            EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = '${PROVISIONING_ROLE}')
              AND pg_catalog.pg_has_role(current_user, '${PROVISIONING_ROLE}', 'SET') AS can_set`,
  );
  const me = rows[0];
  if (!me) throw new ProvisioningIdentityError('workspace daily checks: the session identity could not be read.');
  if (me.who === PROVISIONING_ROLE || me.superuser) return 'unchanged';
  if (!me.can_set) {
    throw new ProvisioningIdentityError(
      `the workspace daily-check session refuses the login "${me.who}": it cannot act as ${PROVISIONING_ROLE} (the schema-template owner). The owner login needs SET on ${PROVISIONING_ROLE} (M0 §3.1).`,
    );
  }
  // sql-injection-reviewed: PROVISIONING_ROLE is the module constant 'crewflow', never input (SET ROLE takes no $n parameter).
  await client.query(`SET ROLE ${PROVISIONING_ROLE}`);
  const { rows: after } = await client.query<{ who: string }>('SELECT current_user::text AS who');
  if (after[0]?.who !== PROVISIONING_ROLE) throw new ProvisioningIdentityError(`workspace daily checks: SET ROLE ${PROVISIONING_ROLE} did not take effect.`);
  return 'set-role';
}

/**
 * Security review I4 (PR #227): a PostgreSQL major the process cannot use (unsupported, or not the major the boot gates
 * selected) makes every drift cycle throw UnsupportedPostgresVersionError. That must not look like a routine failed cycle:
 * one explicit ALERT error line names the cause and that nothing was checked, then the error is rethrown so the runtime
 * counts it in the loop's failures stat (workspaceSchemaDriftFailures, shown on the platform-admin queues page). Matched by
 * name: the Worker does not deep-import the server's fingerprint module.
 */
export async function alertOnMajorMismatch<T>(logger: Pick<DailyChecksLogger, 'error'>, loop: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof Error && error.name === 'UnsupportedPostgresVersionError') {
      logger.error(
        `ALERT ${loop}: PostgreSQL version mismatch — ${error.message} Nothing was checked or built this cycle; every cycle fails until the ` +
          'Worker runs against a supported PostgreSQL major (16, 17 or 18) and is restarted.',
      );
    }
    throw error;
  }
}

export interface DailyChecksLogger {
  log(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

/** One daily-check connection: always session-affine (the SET ROLE must stick), on the given endpoint. */
export interface DailyChecksConnectionRequest {
  endpoint: 'primary' | 'elevated';
  purpose: 'probe' | 'drift' | 'orphans';
  sessionAffinity: true;
  statementTimeoutMs: number;
  queryTimeoutMs?: number;
  /** H144 option (ii): open the session with the runtime search_path pin (create-pg-pool.ts `pinnedSearchPath`). */
  pinnedSearchPath?: true;
}

/**
 * H144 option (ii) (follow-up to #587; SQL draft plan-docs/587-h144-SQL-DRAFT.md, "The maintenance binder, left out of
 * (b)"): the core-orphan check's dedicated session opens with the runtime search_path pin, and the start-up gate reads it
 * back once with the (a) boot check, so a planted `ALTER ROLE / ALTER DATABASE ... SET search_path`, or a pooler that
 * drops the startup option, never reaches the orphan scan unseen. The check itself is injected (main.ts binds
 * runtime-search-path.ts assertRuntimeSearchPathPinned): this file adds no deep import into rab-server. Only the
 * orphan check: the schema-drift sessions render catalog text (search_path-dependent) and are unchanged.
 */
export interface DailyChecksSearchPathPin {
  /** Reads the session search_path through `query` (one fixed statement) and throws unless it is the pin. */
  assertPinned(label: string, query: (sql: string) => Promise<unknown>): Promise<unknown>;
}

/**
 * The Worker's PostgreSQL helpers bound to its resolved environment (main.ts binds pgClientConfig / createPgClient /
 * probePgSessionAffinity from @rab/server/database/postgres). Injected so this file has no deep import into rab-server
 * (tools/check-import-boundaries.cjs: the moved loops must not add a worker-deep-import edge).
 */
export interface DailyChecksPg {
  clientConfig(request: DailyChecksConnectionRequest): ClientConfig;
  createClient(request: DailyChecksConnectionRequest): Client;
  probeSessionAffinity(config: ClientConfig, options: { label: string }): Promise<unknown>;
}

export interface WorkspaceDailyChecksOptions {
  pg: DailyChecksPg;
  endpoint: 'primary' | 'elevated';
  runtime: WorkerRuntime;
  logger: DailyChecksLogger;
  /** Owner login: SET ROLE crewflow on every daily-check session (and the start-up identity gate). */
  actAsCrewflow: boolean;
  driftIntervalMs?: number;
  /**
   * XR-12: the cluster lease of the daily loops (main.ts: `redisClusterIntervalLease` on the Worker's Redis). Absent only
   * where a test drives the loops by hand: the daily loops then run on every tick, as before.
   */
  dailyLease?: ClusterIntervalLease;
  /** H144 option (ii): present when the runtime pools are pinned (main.ts: runtimeSearchPathPinned()). */
  orphanSearchPathPin?: DailyChecksSearchPathPin;
}

export async function startWorkspaceDailyCheckLoops(options: WorkspaceDailyChecksOptions): Promise<void> {
  const { pg, endpoint, runtime, logger } = options;
  const onConnect = options.actAsCrewflow ? async (client: Client) => void (await actAsProvisioningRole(client)) : undefined;
  const driftConfig = pg.clientConfig({ endpoint, purpose: 'drift', sessionAffinity: true, statementTimeoutMs: 60_000 });

  // The start-up gate the provisioning boot step used to be: the session SET ROLE must stick (security review L-3: the live
  // two-connection probe), and the login must be able to act as crewflow, before any loop is registered.
  await pg.probeSessionAffinity(pg.clientConfig({ endpoint, purpose: 'probe', sessionAffinity: true, statementTimeoutMs: 5_000, queryTimeoutMs: 5_000 }), {
    label: 'the workspace daily-check session',
  });
  if (onConnect) {
    const client = pg.createClient({ endpoint, purpose: 'drift', sessionAffinity: true, statementTimeoutMs: 5_000, queryTimeoutMs: 5_000 });
    client.on('error', () => undefined);
    try {
      await client.connect();
      await onConnect(client);
    } finally {
      await client.end().catch(() => undefined);
    }
  }

  // H144 option (ii): one orphan-check session, opened exactly as the loop opens it (pinned, the same SET ROLE), must start
  // with the pin before any loop is registered. A refusal (or a failed read) propagates: the Worker does not start.
  const pin = options.orphanSearchPathPin;
  const orphanRequest = (statementTimeoutMs: number, queryTimeoutMs?: number): DailyChecksConnectionRequest => ({
    endpoint,
    purpose: 'orphans',
    sessionAffinity: true,
    statementTimeoutMs,
    ...(queryTimeoutMs === undefined ? {} : { queryTimeoutMs }),
    ...(pin ? { pinnedSearchPath: true as const } : {}),
  });
  if (pin) {
    const client = pg.createClient(orphanRequest(5_000, 5_000));
    client.on('error', () => undefined);
    try {
      await client.connect();
      if (onConnect) await onConnect(client);
      await pin.assertPinned('the Worker core-orphan check session', async (sql) => (await client.query(sql)).rows);
    } finally {
      await client.end().catch(() => undefined);
    }
  }

  runtime.every({
    name: 'workspace schema drift',
    statKeys: { lastRunAt: 'lastWorkspaceSchemaDriftAt', failures: 'workspaceSchemaDriftFailures' },
    ...clusterLeasedLoop({
      leaseName: WORKSPACE_SCHEMA_DRIFT_LEASE,
      intervalMs: options.driftIntervalMs ?? WORKSPACE_SCHEMA_DRIFT_INTERVAL_MS,
      lease: options.dailyLease,
      run: async () => {
        const drift = await alertOnMajorMismatch(logger, 'workspace schema drift', () => runWorkspaceSchemaDriftCycle(driftConfig, onConnect));
        for (const f of drift.findings) {
          logger.warn(`workspace schema drift: workspace=${f.workspaceId} status=${f.status} module=${f.moduleVersion ?? '?'} ${f.detail}`);
        }
        logger.log(`workspace schema drift: checked=${drift.checked} ok=${drift.ok} notReady=${drift.notReady} findings=${drift.findings.length}`);
      },
    }),
  });

  runtime.every({
    name: 'workspace core orphans',
    statKeys: { lastRunAt: 'lastWorkspaceCoreOrphanAt', failures: 'workspaceCoreOrphanFailures' },
    ...clusterLeasedLoop({
      leaseName: WORKSPACE_CORE_ORPHAN_LEASE,
      intervalMs: WORKSPACE_CORE_ORPHAN_INTERVAL_MS,
      lease: options.dailyLease,
      run: async () => {
        // Report only (owner decision pending on repair): counts per workspace / table / column, never ids or values.
        const r = await runWorkspaceCoreOrphanCycle(() => pg.createClient(orphanRequest(60_000)), onConnect);
        for (const f of r.findings) logger.warn(`workspace core orphans: workspace=${f.workspaceId} ${f.table}.${f.column} -> ${f.target}: ${f.rows} row(s)`);
        for (const e of r.errors) logger.warn(`workspace core orphans: workspace=${e.workspaceId} ${e.detail}`);
        logger.log(`workspace core orphans: checked=${r.checked} findings=${r.findings.length} errors=${r.errors.length}`);
      },
    }),
  });
}
