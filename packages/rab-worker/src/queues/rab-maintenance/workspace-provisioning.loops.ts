import type { Client } from 'pg';

import { checkSchemaCompatibility } from '@rab/server/database/boot-checks/database-boot-gates';
import { createPgClient, pgClientConfig, probePgSessionAffinity, ResolvedPgEnvironment } from '@rab/server/database/postgres/index';

import { ReconnectingPgClient } from '../../core/database/reconnecting-pg-client';
import { ClusterIntervalLease, clusterLeasedLoop } from '../../core/scheduler/cluster-interval-lease';
import { WorkerRuntime } from '../../core/runtime/worker-runtime';
import { runWorkspaceProvisioningCycle } from './workspace-provisioning.job';
import { runWorkspaceCoreOrphanCycle } from './workspace-core-orphans.job';
import { runWorkspaceSchemaDriftCycle } from './workspace-schema-drift.job';

/**
 * The workspace provisioning and schema-drift loops, ONE implementation shared by:
 *   - the Worker jobs process (owner-login architecture, T4): provisioning runs IN-PROCESS on the one PG_DATABASE_URL
 *     owner login (crewflow_owner), with `actAsCrewflow` — every provisioning and drift session runs `SET ROLE crewflow`, so
 *     the workspace DDL, the registry/ledger writes and the provision guard see exactly the identity the separate
 *     provisioner always had (and M-T2's registry allow-list admits it);
 *   - (formerly) the superseded separate provisioner process (workspace-provisioner.main.ts, removed in X5.1), whose login
 *     already WAS crewflow; an already-crewflow or superuser session is still left untouched.
 *
 * Moved here UNCHANGED from the separate provisioner process (workspace-provisioner.main.ts, since removed in X5.1):
 *   - its own session-affine ReconnectingPgClient (never a pool connection: provisionWorkspaceSchema runs BEGIN/COMMIT
 *     pairs and holds a SESSION advisory lock), probed for session affinity first, reconnecting with bounded backoff;
 *   - the per-cycle provisioner-strict schema check (`checkSchemaCompatibility` with process 'provisioner': ledger ahead,
 *     a provision function that is not this code's module, a READY workspace above this code — all skip the cycle);
 *   - the bounded provisioning advisory lock with `shouldAbort` (abandoned at once when shutdown begins; a busy lock skips
 *     the tick, recorded as idle, never stamped);
 *   - the daily alert-only drift loop on its own short-lived connection;
 *   - XR-12: the two daily loops (schema drift, core orphans) run once per interval for the whole cluster, behind a Redis
 *     lease (`clusterLeasedLoop`): not at every Worker start and not once per replica any more. Provisioning itself keeps
 *     its 5 s tick: its bounded advisory lock already lets one replica work and the others skip at once;
 *   - the durable CREATING / FAILED / READY ledger and readiness states and `createFor` semantics, which live in
 *     runWorkspaceProvisioningCycle / provisionWorkspaceSchema and are not touched.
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
 * Owner-login architecture: the provisioning session acts as `crewflow` (the schema-template owner), via `SET ROLE` on its
 * own dedicated, non-pooled connection. Already crewflow, or the bootstrap superuser (tests, local setup): unchanged. A
 * login that cannot SET crewflow is refused — provisioning would otherwise fail later, half-way through a workspace.
 *
 * SECURITY TRADE-OFF (owner-login, recorded for review): a session-level `SET ROLE` can be undone by `RESET ROLE` on the
 * same session. This connection executes only this module's fixed statements (no request input ever reaches it), it is
 * never returned to a pool, and the role is re-asserted on every reconnect. The owner login could act as crewflow anyway
 * (it holds SET on it, M0 §3.1); this narrows what the provisioning session can do, it is not a privilege boundary.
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
  if (!me) throw new ProvisioningIdentityError('workspace provisioning: the session identity could not be read.');
  if (me.who === PROVISIONING_ROLE || me.superuser) return 'unchanged';
  if (!me.can_set) {
    throw new ProvisioningIdentityError(
      `workspace provisioning refuses the login "${me.who}": it cannot act as ${PROVISIONING_ROLE} (the schema-template owner). The owner login needs SET on ${PROVISIONING_ROLE} (M0 §3.1).`,
    );
  }
  // sql-injection-reviewed: PROVISIONING_ROLE is the module constant 'crewflow', never input (SET ROLE takes no $n parameter).
  await client.query(`SET ROLE ${PROVISIONING_ROLE}`);
  const { rows: after } = await client.query<{ who: string }>('SELECT current_user::text AS who');
  if (after[0]?.who !== PROVISIONING_ROLE) throw new ProvisioningIdentityError(`workspace provisioning: SET ROLE ${PROVISIONING_ROLE} did not take effect.`);
  return 'set-role';
}

/**
 * Per-cycle re-check (Agent 3's recommendation): before every provisioning cycle the session must still be `crewflow`. A
 * session whose role was reset (anything that ran RESET ROLE on it) is refused for that cycle with ProvisioningIdentityError;
 * the caller drops the connection, so the next cycle reconnects and `actAsProvisioningRole` re-applies the role.
 */
export async function assertProvisioningIdentity(client: Pick<Client, 'query'>): Promise<void> {
  const { rows } = await client.query<{ who: string }>('SELECT current_user::text AS who');
  const who = rows[0]?.who;
  if (who !== PROVISIONING_ROLE) {
    throw new ProvisioningIdentityError(`workspace provisioning: the session is "${who ?? 'unknown'}", not ${PROVISIONING_ROLE}; this cycle is skipped and the connection is reopened.`);
  }
}

/**
 * Security review I4 (PR #227): a PostgreSQL major the process cannot use (unsupported, or not the major the boot gates
 * selected) makes every drift / provisioning cycle throw UnsupportedPostgresVersionError. That must not look like a routine
 * failed cycle: one explicit ALERT error line names the cause and that nothing was checked or built, then the error is
 * rethrown so the runtime counts it in the loop's failures stat (workspaceSchemaDriftFailures /
 * workspaceProvisioningFailures, shown on the platform-admin queues page). Matched by name: the Worker does not deep-import
 * the server's fingerprint module.
 */
export async function alertOnMajorMismatch<T>(logger: Pick<ProvisioningLoopsLogger, 'error'>, loop: string, run: () => Promise<T>): Promise<T> {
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

export interface ProvisioningLoopsLogger {
  log(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export interface ProvisioningLoopsOptions {
  pg: ResolvedPgEnvironment;
  endpoint: 'primary' | 'elevated';
  runtime: WorkerRuntime;
  logger: ProvisioningLoopsLogger;
  intervalMs: number;
  /** The migration list the per-cycle schema check compares with the ledger (the boot gates' list). */
  expectedMigrations: readonly string[];
  production: boolean;
  /** Owner login: SET ROLE crewflow on every provisioning and drift session. */
  actAsCrewflow: boolean;
  driftIntervalMs?: number;
  /**
   * XR-12: the cluster lease of the daily loops (main.ts: `redisClusterIntervalLease` on the Worker's Redis). Absent only
   * where a test drives the loops by hand: the daily loops then run on every tick, as before.
   */
  dailyLease?: ClusterIntervalLease;
}

export interface WorkspaceProvisioningLoopsHandle {
  close(): Promise<void>;
}

export async function startWorkspaceProvisioningLoops(options: ProvisioningLoopsOptions): Promise<WorkspaceProvisioningLoopsHandle> {
  const { pg, endpoint, runtime, logger } = options;
  const onConnect = options.actAsCrewflow ? async (client: Client) => void (await actAsProvisioningRole(client)) : undefined;
  // No statement or query timeout on the provisioning client (workspace DDL can run long); the drift check keeps its own 60 s.
  const provisioningConfig = pgClientConfig(pg, { endpoint, purpose: 'provisioning', sessionAffinity: true, statementTimeoutMs: 0, queryTimeoutMs: 0 });
  const driftConfig = pgClientConfig(pg, { endpoint, purpose: 'drift', sessionAffinity: true, statementTimeoutMs: 60_000 });
  // Security review L-3: the provisioning lock is a SESSION advisory lock held across BEGIN/COMMIT pairs, so the connection
  // must be session-stable: the live two-connection probe, before the first connection and cycle.
  await probePgSessionAffinity(pgClientConfig(pg, { endpoint, purpose: 'probe', sessionAffinity: true, statementTimeoutMs: 5_000, queryTimeoutMs: 5_000 }), {
    label: 'the provisioner session-lock connection',
  });
  // W6-E2E-05: survives a database restart / failover / idle kill (bounded exponential backoff); the first connection
  // (and, under the owner login, its SET ROLE) must succeed at start-up.
  const provisioning = new ReconnectingPgClient(provisioningConfig, { label: 'provisioning', logger, initialBackoffMs: 1_000, maxBackoffMs: 30_000, onConnect });
  try {
    await provisioning.acquire();
  } catch (error) {
    // Idle-quiet D (security review F3 of #383): the Worker retries this start in-process, so a failed first connection (or
    // its SET ROLE) closes the client it opened before the error goes back; no loop is registered yet.
    await provisioning.close().catch(() => undefined);
    throw error;
  }

  // Phase B: a release can migrate the database while this (older) code keeps running. Before every cycle the ledger and the
  // provision function are re-assessed; an incompatible database skips the cycle and is logged once per change.
  let lastCompatibilityRefusal: string | null = null;
  const compatibleForThisCycle = async (): Promise<boolean> => {
    const client = await provisioning.acquire();
    try {
      await checkSchemaCompatibility(async (sql, params) => (await client.query(sql, params as unknown[])).rows, {
        process: 'provisioner',
        production: options.production,
        expected: [...options.expectedMigrations],
        label: 'provisioner process',
      });
      if (lastCompatibilityRefusal !== null) logger.log('workspace provisioning: the database is compatible with this image again; provisioning resumes');
      lastCompatibilityRefusal = null;
      return true;
    } catch (error) {
      if (error instanceof Error && error.name === 'SchemaCompatibilityError') {
        if (error.message !== lastCompatibilityRefusal) logger.error(`workspace provisioning: skipped, ${error.message}`);
        lastCompatibilityRefusal = error.message;
        return false;
      }
      throw error;
    }
  };

  runtime.every({
    name: 'workspace provisioning',
    intervalMs: options.intervalMs,
    statKeys: { lastRunAt: 'lastWorkspaceProvisioningAt', failures: 'workspaceProvisioningFailures' },
    run: async () => {
      if (options.actAsCrewflow) {
        const client = await provisioning.acquire();
        try {
          await assertProvisioningIdentity(client);
        } catch (error) {
          provisioning.invalidate(client, 'the session is no longer crewflow');
          throw error; // the cycle fails (counted as a failure); the next one reconnects and re-applies the role
        }
      }
      if (!(await compatibleForThisCycle())) return false;
      const result = await alertOnMajorMismatch(logger, 'workspace provisioning', async () =>
        runWorkspaceProvisioningCycle(await provisioning.acquire(), undefined, { shouldAbort: () => runtime.isShuttingDown }),
      );
      if (!result.lockAcquired) {
        logger.log('workspace provisioning: skipped — another provisioner held the provisioning lock for the whole bounded wait');
        return false;
      }
      if (result.attempted) logger.log(`workspace provisioning: attempted=${result.attempted} ready=${result.ready} failed=${result.failed}`);
      return true;
    },
  });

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
        const r = await runWorkspaceCoreOrphanCycle(() => createPgClient(pg, { endpoint, purpose: 'orphans', sessionAffinity: true, statementTimeoutMs: 60_000 }), onConnect);
        for (const f of r.findings) logger.warn(`workspace core orphans: workspace=${f.workspaceId} ${f.table}.${f.column} -> ${f.target}: ${f.rows} row(s)`);
        for (const e of r.errors) logger.warn(`workspace core orphans: workspace=${e.workspaceId} ${e.detail}`);
        logger.log(`workspace core orphans: checked=${r.checked} findings=${r.findings.length} errors=${r.errors.length}`);
      },
    }),
  });

  return { close: () => provisioning.close() };
}
