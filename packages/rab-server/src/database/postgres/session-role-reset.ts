import type { Pool, PoolClient } from 'pg';
import type { DataSource } from 'typeorm';

import { recordSqlQuery } from '../../engine/observability/request-context';

/**
 * Pool safety for the owner login (M0 §6.4 control 3; G-09 "pool poisoning", owner-accepted residual otherwise).
 *
 * THE THREAT. `SET ROLE x` or `SELECT set_config('role', 'x', false)` is SESSION-level: it survives COMMIT. The owner
 * login crewflow_owner may SET ROLE to rab_secure_owner and crewflow, so one injected statement in request A would make
 * every later request served on the same pooled connection run as rab_secure_owner — which bypasses the M-T1 policies
 * (CURRENT_USER = 'rab_secure_owner') and reads every tenant's pre-auth rows. The restricted crewflow_app login could not
 * SET ROLE to anything, so this did not exist before the owner login.
 *
 * TWO LAYERS (both cheap, neither replaces the other):
 *  1. on CHECKOUT — `installSessionRoleResetOnAcquire(pool)`: pg-pool emits 'acquire' synchronously BEFORE it hands the
 *     client to the caller, and a pg Client runs queries strictly in submission order, so the `RESET ROLE` queued here
 *     executes before the caller's first statement — every user of the pool (tenant-context or not: pre-auth lookups,
 *     health checks, jobs) starts as the login itself. COST (ST-04): JavaScript never awaits it here, but it is still ONE
 *     SERIAL ROUND TRIP per checkout — pg runs without pipelining, so the caller's first statement (`START TRANSACTION`)
 *     waits in the client's queue for this statement's ReadyForQuery. It is counted in `request_complete.sqlCount`
 *     (ST-05, below); pg_stat_statements top-level calls remain the ground truth for statement counts.
 *  2. inside every tenant-context transaction — TenantContextService's binding SELECT resets the role transaction-locally
 *     (TO-1, owner 2026-12-17: `set_config('role', 'none', true)` in a fenced subquery, no separate statement) and asserts
 *     `current_user = session_user` before anything else runs (fails closed: throws, nothing runs). Being transaction-local,
 *     it does not clean the connection itself (the role comes back at COMMIT / ROLLBACK); layer 1 does that.
 *
 * WHY NOT `DISCARD ALL`: it cannot run inside a transaction block (it errors), and on checkout it would also
 * `UNLISTEN *` (the Worker's wake listener), release session advisory locks (the scan / migration locks) and drop
 * prepared statements — far more than this threat needs. `RESET ROLE` is allowed inside and outside a transaction and in
 * READ ONLY transactions; it touches nothing else. node-postgres uses unnamed prepared statements by default, which are
 * unaffected either way.
 *
 * NOT COVERED (residual, recorded in THREAT-MODEL.md): other session-level settings an injected statement can leave
 * behind (e.g. `set_config('rab.organisation_id', …, false)` — the tenant GUCs are re-bound transaction-locally on every
 * tenant-context call, which overrides them there), and anything injected SQL does inside its own request.
 *
 * A FAILED CHECKOUT RESET FAILS CLOSED (2026-12-17, with TO-1: layer 2 is transaction-local, so layer 1 is the only control
 * that cleans the connection itself). The connection is never used again: the reset's callback ends the client (Client#end
 * sends Terminate) BEFORE pg sends the caller's first statement, so PostgreSQL never executes anything after the failed
 * reset on that backend (it exits on Terminate and discards what follows). The caller's queued statements fail with
 * "Connection terminated" (a clean error for that request; nothing is retried here, so a database outage gives errors, not a
 * retry storm), and pg-pool removes the ended client when it is released (`client._ending`), so the next checkout gets a
 * new connection. The callback form is deliberate: pg calls a query callback synchronously on the ErrorResponse, before it
 * processes ReadyForQuery and sends the next queued query; a promise `.catch` would run only after that query was sent.
 */
export const RESET_ROLE_SQL = 'RESET ROLE';

const installed = new WeakSet<object>();

export function installSessionRoleResetOnAcquire(pool: Pool, log: (line: string) => void = (l) => console.warn(l)): void { // eslint-disable-line no-console
  if (installed.has(pool)) return;
  installed.add(pool);
  pool.on('acquire', (client: PoolClient) => {
    // ST-05: this statement bypasses TypeORM's logger, which is where every other statement is counted. Count it here so
    // request_complete.sqlCount includes the checkout reset. Attribution: in the usual case (an idle client, or a new
    // one) 'acquire' runs in the async context of the request that asked for the connection; when the pool was full it
    // runs in the context of the request that released the client, so under pool contention one request's count can move
    // to another. A no-op outside a request context (Worker, boot, scripts).
    recordSqlQuery(false);
    // Queued before the caller's first query (see layer 1). Never awaited here: 'acquire' handlers are synchronous.
    // Callback form, not a promise: see "A FAILED CHECKOUT RESET FAILS CLOSED" above.
    client.query(RESET_ROLE_SQL, (error: (Error & { code?: string }) | null) => {
      if (!error) return;
      log(`[pool-safety] RESET ROLE on checkout failed (driver code ${error.code ?? 'unknown'}); connection discarded, this checkout fails closed`);
      discardClient(client);
    });
  });
}

/**
 * Ends a checked-out client whose checkout reset failed: Terminate is written ahead of anything the caller queued, every
 * queued query fails with "Connection terminated", and pg-pool removes the client on release (it is `_ending`). Exported
 * for the unit test only.
 */
export function discardClient(client: Pick<PoolClient, 'end'>): void {
  client.end().catch(() => undefined); // the 'end' outcome is irrelevant here: the client is never used again
}

/** The pg Pool(s) behind an initialized TypeORM postgres DataSource (master + any replicas). */
export function installSessionRoleResetOnDataSource(dataSource: DataSource): void {
  const driver = dataSource.driver as unknown as { master?: Pool; slaves?: Pool[] };
  if (driver.master) installSessionRoleResetOnAcquire(driver.master);
  for (const slave of driver.slaves ?? []) installSessionRoleResetOnAcquire(slave);
}
