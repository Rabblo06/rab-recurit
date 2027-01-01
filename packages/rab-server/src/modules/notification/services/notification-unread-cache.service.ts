import { Injectable, Logger } from '@nestjs/common';

import { AuthCacheRedisClientProvider } from '../../../engine/core-modules/auth/services/auth-cache-redis-client.provider';
import { EnvironmentService } from '../../../engine/core-modules/environment/environment.service';

/** Seconds. A backstop only: the revision in the key is what makes an old count unreachable. */
export const NOTIFICATION_UNREAD_CACHE_TTL_SECONDS = 300;

/**
 * Fill = refuse when this inbox's high-water revision is already newer (a late fill from an older revision), else raise
 * the high-water mark and write the count. KEYS[1] = count key, KEYS[2] = high-water key; ARGV = revision, count, ttl.
 */
const FILL_SCRIPT = `
local hw = tonumber(redis.call('GET', KEYS[2]) or '-1')
local rev = tonumber(ARGV[1])
if hw ~= nil and hw > rev then return 0 end
redis.call('SET', KEYS[2], ARGV[1], 'EX', ARGV[3])
redis.call('SET', KEYS[1], ARGV[2], 'EX', ARGV[3])
return 1
`;

export interface UnreadCacheScope {
  organisationId: string;
  workspaceId: string | null;
  userId: string;
}

/**
 * Step 9 — the unread-badge cache (NOTIFICATION_UNREAD_CACHE_ENABLED, default on since 1 Jan 2027; false is the emergency off).
 *
 *   key = crewflow:{env}:notifunread:{org}:{workspace|none}:{user}:r{revision}
 *   hw  = crewflow:{env}:notifunread:{org}:{workspace|none}:{user}:hw
 *
 * The revision is `core.notification_inbox_revision.revision`, read by the caller in its own tenant transaction; it is
 * bumped in the same transaction as every notification insert / read-state change, so a new notification or a "mark
 * read" makes every older key unreachable at the instant it commits. Nothing is ever deleted on write.
 *
 * Fail open on speed, never on access: the value is a badge number for the caller's OWN inbox (the key is built from the
 * verified session's organisation, workspace and user, never from the request), it never grants or denies anything, and
 * any Redis failure (down, slow, malformed value) is a plain miss that reads PostgreSQL. Uses the request-path client
 * profile (`AuthCacheRedisClientProvider`: one retry, no offline queue, 150 ms command timeout). Namespace
 * `notifunread`, the same `crewflow:{env}:<namespace>:` shape as `authctx` / `entitycache` / `usersession`, so the
 * namespace-scoped `cache:flush` of PR #430 can list it (`engine:notification-unread` → `notifunread`) once both land.
 */
@Injectable()
export class NotificationUnreadCacheService {
  private readonly logger = new Logger(NotificationUnreadCacheService.name);

  constructor(
    private readonly redis: AuthCacheRedisClientProvider,
    private readonly env: EnvironmentService,
  ) {}

  isEnabled(): boolean {
    return this.env.get('NOTIFICATION_UNREAD_CACHE_ENABLED');
  }

  private base(scope: UnreadCacheScope): string {
    return `crewflow:${this.env.get('NODE_ENV')}:notifunread:${scope.organisationId}:${scope.workspaceId ?? 'none'}:${scope.userId}`;
  }

  countKey(scope: UnreadCacheScope, revision: string): string {
    return `${this.base(scope)}:r${revision}`;
  }

  highWaterKey(scope: UnreadCacheScope): string {
    return `${this.base(scope)}:hw`;
  }

  /** Never throws. `null` = miss (absent, malformed, Redis unavailable or the flag off). */
  async get(scope: UnreadCacheScope, revision: string): Promise<number | null> {
    if (!this.isEnabled()) return null;
    try {
      const raw = await this.redis.client.get(this.countKey(scope, revision));
      if (raw === null || !/^\d{1,9}$/.test(raw)) return null;
      return Number(raw);
    } catch (error) {
      this.logger.debug(`unread cache GET failed, reading PostgreSQL: ${(error as Error).message}`);
      return null;
    }
  }

  /** Best effort, never throws. Returns whether the fill was written (false = refused as late, failed, or disabled). */
  async fill(scope: UnreadCacheScope, revision: string, count: number): Promise<boolean> {
    if (!this.isEnabled() || !/^\d{1,18}$/.test(revision) || !Number.isInteger(count) || count < 0) return false;
    try {
      const written = await this.redis.client.eval(
        FILL_SCRIPT,
        2,
        this.countKey(scope, revision),
        this.highWaterKey(scope),
        revision,
        String(count),
        String(NOTIFICATION_UNREAD_CACHE_TTL_SECONDS),
      );
      return Number(written) === 1;
    } catch (error) {
      this.logger.debug(`unread cache fill failed, continuing without caching: ${(error as Error).message}`);
      return false;
    }
  }
}
