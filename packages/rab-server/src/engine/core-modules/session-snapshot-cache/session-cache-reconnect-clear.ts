import { deleteCacheNamespace, queuePrefixOverlapsNamespace } from '../../../database/typeorm/scripts/migrate/entity-cache-flush';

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
 *   - starts CLOSED, whatever the client's state (review-552-H153 L-1): the failed deletes that matter may come from the
 *     previous instance of this deployment (a restart within the 60 s TTL loses the breaker) or from the worker or a CLI
 *     command, none of which leaves state in this process. So the FIRST connection is cleared too: at once when attached
 *     to a client that is already ready, otherwise on its first 'ready';
 *   - CLOSES on the client's 'close', 'reconnecting' or 'end' event (a lost connection, or a start while Redis is down);
 *   - on every 'ready' that finds it closed (a new connection, or the first one) runs `deleteCacheNamespace('usersession')`: SCAN MATCH
 *     `crewflow:<NODE_ENV>:usersession:*` and UNLINK, skipping every protected key family (queues, locks, leases, rate
 *     limits, MFA / step-up state; entity-cache-flush.ts `isFlushableKey`) and refusing a BULLMQ_PREFIX that overlaps the
 *     namespace. The same function `cache:flush usersession` uses; for this namespace it always keeps the F-1 generation
 *     counters (entity-cache-flush.ts `isSessionGenerationKey`). Never FLUSHDB / FLUSHALL, never a broader pattern;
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

export { isSessionGenerationKey } from '../../../database/typeorm/scripts/migrate/entity-cache-flush';

/** True when the scoped clear can never run for this configuration (an invalid env name counts: it refuses too). */
export function sessionCacheClearRefused(envName: string, bullmqPrefix: string | undefined): boolean {
  try {
    return queuePrefixOverlapsNamespace('usersession', envName, bullmqPrefix);
  } catch {
    return true;
  }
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
  // Review I-4: a BULLMQ_PREFIX that overlaps the session-cache prefix makes every clear refuse, so the gate never opens
  // and the cache stays off (fail closed). Say so once at boot; the line names the setting, never a key or a prefix value.
  if (!options.clear && sessionCacheClearRefused(options.envName, options.bullmqPrefix)) {
    options.logger.warn(
      'session cache stays OFF (bullmq_prefix_overlaps_session_cache): BULLMQ_PREFIX overlaps the session-cache key prefix, so the scoped clear always refuses; requests read PostgreSQL. Set BULLMQ_PREFIX outside the session-cache namespace',
    );
  }
  const retryMs = options.retryMs ?? RECONNECT_CLEAR_RETRY_MS;
  const clear =
    options.clear ?? ((c: ReconnectClearClient) => deleteCacheNamespace(c as never, 'usersession', options.envName, { bullmqPrefix: options.bullmqPrefix }));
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
    // Open = this connection was already cleared; clearing = a clear for it is running. Closed: clear now.
    if (state !== 'closed') return;
    epoch += 1;
    startClear();
  };

  attachedClient = client;
  // L-1: closed from the start; PostgreSQL serves until the first clear finished.
  epoch += 1;
  state = 'closed';
  client.on('close', close);
  client.on('reconnecting', close);
  client.on('end', close);
  client.on('ready', onReady);
  // Already connected when attached: no 'ready' will follow, so clear now.
  if (client.status === 'ready') startClear();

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
