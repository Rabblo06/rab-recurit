import { deleteCacheNamespace } from '../../../database/typeorm/scripts/migrate/entity-cache-flush';

/**
 * Owner H153 (28 Dec 09:00), one step on top of Twenty: "when Redis reconnects, clear only the session-cache keys (a scoped
 * SCAN and UNLINK of the session-cache prefix; never queues, locks or rate limits) before using the cache again. Read from
 * Postgres until that finishes."
 *
 * Why: while this process could not reach Redis, every session-cache delete it attempted failed (a sign-out, a revoke, a role
 * change). The entries those deletes were meant to remove may still be in Redis when the connection comes back. The breaker
 * (cache-delete-breaker.ts) already stops session-snapshot hits for 60 s after a failed delete; this gate makes the rule
 * explicit and independent of timing: after a lost connection, NO session-cache read or write (C1 v1 and the v2 snapshot)
 * happens until the session-cache namespace has been cleared on the new connection.
 *
 * The gate:
 *   - starts OPEN when attached to a client that is connecting or connected (the first connection needs no clear: this
 *     process has attempted no delete yet), CLOSED when attached to one whose connection is already lost;
 *   - CLOSES on the client's 'close', 'reconnecting' or 'end' event (a lost connection, or a start while Redis is down);
 *   - on the next 'ready' (a new connection) runs `deleteCacheNamespace('usersession')`: SCAN MATCH
 *     `crewflow:<NODE_ENV>:usersession:*` and UNLINK, skipping every protected key family (queues, locks, leases, rate
 *     limits, MFA / step-up state; entity-cache-flush.ts `isFlushableKey`) and refusing a BULLMQ_PREFIX that overlaps the
 *     namespace. The same function `cache:flush usersession` uses, minus the generation counters (`isSessionGenerationKey`).
 *     Never FLUSHDB / FLUSHALL, never a broader pattern;
 *   - OPENS only when that clear completed on the connection it started on. A clear that fails, or that a newer disconnect
 *     overtook, leaves the gate closed (fail closed: requests read PostgreSQL); a failed clear is retried every
 *     `RECONNECT_CLEAR_RETRY_MS` while the connection is up, and the next 'ready' starts a fresh one.
 * `sessionCacheEpoch()` changes every time the gate closes, so a fill that started before a disconnect can't store its
 * answer after the clear (the snapshot cache compares the epoch of its fill ticket).
 *
 * Process-wide (like the breaker): the C1 and v2 services read it without a new dependency. Not attached (both session
 * caches off, or a process without AuthModule) = always open, no Redis command, today's behaviour. Never throws; logs carry
 * counts and a code label only, never a key or a Redis message.
 */
export const RECONNECT_CLEAR_RETRY_MS = 5_000;

/**
 * The F-1 generation counters (`usersession:v2:{sgen|ugen|ogen}:`) are KEPT by the reconnect clear. They hold no session
 * data, only a number that must never go backwards: deleting one would let another replica's fill that read the counter
 * as absent before a revoke store its pre-revoke answer after the revoke's bump (counter 1, then deleted, reads absent
 * again). Keeping them makes the clear narrower, never wider; every entry (`v1:*`, `v2:tok`, `v2:bsid`) is removed.
 */
export function isSessionGenerationKey(key: string): boolean {
  return /:usersession:v2:(?:sgen|ugen|ogen):/.test(key);
}

/** The ioredis surface the gate uses (events + the two commands of the scoped clear). */
export interface ReconnectClearClient {
  status: string;
  on(event: 'ready' | 'close' | 'reconnecting' | 'end', listener: () => void): unknown;
  removeListener(event: 'ready' | 'close' | 'reconnecting' | 'end', listener: () => void): unknown;
  scan(cursor: string, ...args: Array<string | number>): Promise<[string, string[]]>;
  unlink(...keys: string[]): Promise<number>;
}

export interface ReconnectClearOptions {
  /** NODE_ENV: the namespace prefix is `crewflow:<envName>:usersession:`. */
  envName: string;
  bullmqPrefix?: string;
  logger: { log(message: string): void; warn(message: string): void };
  retryMs?: number;
  /** Test seam: replaces the scoped clear (the real one is `deleteCacheNamespace('usersession')`). */
  clear?: (client: ReconnectClearClient) => Promise<{ scannedKeys: number; deletedKeys: number; skippedKeys: number }>;
}

type GateState = 'open' | 'closed' | 'clearing';

let attachedClient: ReconnectClearClient | null = null;
let state: GateState = 'open';
let epoch = 0;
let run = 0;
let lastClear: { at: number; deletedKeys: number; ok: boolean } | null = null;
let detachCurrent: (() => void) | null = null;

/** True while session-cache reads and writes may run (always true when nothing is attached). */
export function sessionCacheGateOpen(): boolean {
  return attachedClient === null || state === 'open';
}

/** Changes every time the gate closes. A fill compares the value it started with. */
export function sessionCacheEpoch(): number {
  return epoch;
}

/** Diagnostics only (no key, no id). */
export function sessionCacheGateState(): { attached: boolean; state: GateState; epoch: number; lastClear: typeof lastClear } {
  return { attached: attachedClient !== null, state, epoch, lastClear };
}

/**
 * Attaches the gate to the session caches' Redis client (one per process; a second attach replaces the first). Returns a
 * detach function (called on module destroy).
 */
export function attachSessionCacheReconnectClear(client: ReconnectClearClient, options: ReconnectClearOptions): () => void {
  detachCurrent?.();
  const retryMs = options.retryMs ?? RECONNECT_CLEAR_RETRY_MS;
  const clear =
    options.clear ?? ((c: ReconnectClearClient) => deleteCacheNamespace(c as never, 'usersession', options.envName, { bullmqPrefix: options.bullmqPrefix, keepKey: isSessionGenerationKey }));
  let retryTimer: NodeJS.Timeout | null = null;

  const cancelRetry = (): void => {
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = null;
  };

  const close = (): void => {
    cancelRetry();
    if (state !== 'closed') epoch += 1;
    state = 'closed';
    run += 1; // a clear still running belongs to the lost connection: it can no longer open the gate
  };

  const startClear = (): void => {
    cancelRetry();
    const mine = ++run;
    state = 'clearing';
    void (async () => {
      try {
        const result = await clear(client);
        if (mine !== run) return; // overtaken by a newer disconnect or 'ready'
        state = 'open';
        lastClear = { at: Date.now(), deletedKeys: result.deletedKeys, ok: true };
        options.logger.log(
          `session cache cleared after a Redis reconnect (${result.deletedKeys} key(s) removed of ${result.scannedKeys} scanned, ${result.skippedKeys} left alone); the cache is in use again`,
        );
      } catch {
        if (mine !== run) return;
        state = 'closed';
        lastClear = { at: Date.now(), deletedKeys: 0, ok: false };
        options.logger.warn(
          `session cache clear after a Redis reconnect failed (reconnect_clear_failed); requests keep reading PostgreSQL and the clear is retried in ${retryMs} ms`,
        );
        if (client.status === 'ready') {
          retryTimer = setTimeout(() => {
            retryTimer = null;
            if (mine === run && state === 'closed' && client.status === 'ready') startClear();
          }, retryMs);
          retryTimer.unref?.();
        }
      }
    })();
  };

  const onReady = (): void => {
    // The first connection (gate still open) needs no clear; a connection that follows a lost one does.
    if (state === 'open') return;
    epoch += 1;
    startClear();
  };

  attachedClient = client;
  // Attached while the connection is already lost (a start while Redis is down): closed until a clear on the next 'ready'.
  if (client.status === 'close' || client.status === 'reconnecting' || client.status === 'end') {
    epoch += 1;
    state = 'closed';
  } else {
    state = 'open';
  }
  client.on('close', close);
  client.on('reconnecting', close);
  client.on('end', close);
  client.on('ready', onReady);

  const detach = (): void => {
    cancelRetry();
    client.removeListener('close', close);
    client.removeListener('reconnecting', close);
    client.removeListener('end', close);
    client.removeListener('ready', onReady);
    if (attachedClient === client) {
      attachedClient = null;
      state = 'open';
      run += 1;
    }
    if (detachCurrent === detach) detachCurrent = null;
  };
  detachCurrent = detach;
  return detach;
}

/** Test seam only. */
export function resetSessionCacheGateForTests(): void {
  detachCurrent?.();
  attachedClient = null;
  state = 'open';
  epoch = 0;
  run = 0;
  lastClear = null;
}
