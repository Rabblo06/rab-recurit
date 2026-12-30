import type { UserSessionCacheTarget } from '../auth/services/user-session-cache-invalidation';
import { tripCacheDeleteBreaker } from './cache-delete-breaker';
import { markRequestCacheDeleteFailed } from './pending-cache-deletes';

/**
 * Recruit prompt §7 PR B, F-1 generation fence (lead OK 27 Dec, a tightening of SESSIONS-LIKE-TWENTY Y6; Redis only, no SQL).
 *
 * Every session-cache invalidation (`UserSessionCacheService.invalidate`, the one place every revoke, role, suspension,
 * membership and organisation change reaches) first increments the generation counter of its target (session, user or
 * organisation), THEN deletes the indexed entries. A session-snapshot fill reads the three counters BEFORE its PostgreSQL
 * snapshot and stores its entry only if all three are unchanged (one Lua script: compare, SET, SADD). So a fill that read
 * PostgreSQL before a change committed can never store its now-stale answer after that change's delete ran:
 *   - its store lands before the INCR: the entry is already in the index sets, and the delete that follows removes it;
 *   - its store lands after the INCR: the counters differ and the script refuses to store.
 * (Redis runs commands one at a time, so one of the two always holds.) Keycloak's revision fence, re-implemented.
 *
 * Process-wide registration (like user-session-cache-invalidation.ts), so UserSessionCacheService needs no dependency on
 * the session-snapshot service. Registered only while USER_SESSION_SNAPSHOT_CACHE_ENABLED is true: with the flag off no
 * counter is touched (off = today's Redis traffic).
 */
export interface SessionSnapshotGenerationBumper {
  bumpGeneration(target: UserSessionCacheTarget): Promise<void>;
}

let current: SessionSnapshotGenerationBumper | null = null;

export function registerSessionSnapshotGenerationBumper(bumper: SessionSnapshotGenerationBumper): void {
  current = bumper;
}

export function unregisterSessionSnapshotGenerationBumper(bumper: SessionSnapshotGenerationBumper): void {
  if (current === bumper) current = null;
}

/**
 * Called first by every invalidation. Never throws: a counter that could not be incremented trips the breaker (this
 * process then serves no session-snapshot hit for 60 s, so no entry stored meanwhile is ever read), and the delete still runs.
 */
export async function bumpSessionSnapshotGenerations(target: UserSessionCacheTarget): Promise<void> {
  const bumper = current;
  if (!bumper) return;
  try {
    await bumper.bumpGeneration(target);
  } catch {
    tripCacheDeleteBreaker('generation_bump_failed');
    markRequestCacheDeleteFailed(); // H153: sign-out shows it (the breaker only protects THIS process).
  }
}
