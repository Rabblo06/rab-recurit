import { Injectable, Logger } from '@nestjs/common';
import { createHash, randomUUID } from 'crypto';

import { AuthCacheRedisClientProvider } from '../../../../engine/core-modules/auth/services/auth-cache-redis-client.provider';
import { EnvironmentService } from '../../../../engine/core-modules/environment/environment.service';
import { ExpensiveActionRateLimitService } from '../../../../engine/core-modules/rate-limit/expensive-action-rate-limit.service';
import { LOGIC_FUNCTION_CONCURRENCY, LOGIC_FUNCTION_LEASE_TTL_MS, LOGIC_FUNCTION_RATE_ACTION } from '../../logic-function-executor/constants/execution.constants';
import { LogicFunctionConcurrencyException, LogicFunctionLimiterUnavailableException } from '../../logic-function-executor/exceptions/execution.exceptions';

/**
 * Concurrency lease, one atomic EVAL using Redis' own clock (instances with skewed clocks agree).
 *
 * KEYS[1] = the actor's lease set, KEYS[2] = the organisation's (sorted sets: member = lease id, score = expiry ms).
 * ARGV    = lease id, lease TTL ms, actor limit, organisation limit.
 *
 * Expired leases are dropped first (a crashed process frees its slot after the TTL). If EITHER set is full nothing is
 * written (no partial lease). Returns {1, 0} admitted, {0, 1} actor full, {0, 2} organisation full. Never scans or
 * flushes; touches only its two keys.
 */
export const LOGIC_FUNCTION_LEASE_SCRIPT = `
local clock = redis.call('TIME')
local now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
local ttl = tonumber(ARGV[2])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', now)
if redis.call('ZCARD', KEYS[1]) >= tonumber(ARGV[3]) then return {0, 1} end
if redis.call('ZCARD', KEYS[2]) >= tonumber(ARGV[4]) then return {0, 2} end
redis.call('ZADD', KEYS[1], now + ttl, ARGV[1])
redis.call('ZADD', KEYS[2], now + ttl, ARGV[1])
redis.call('PEXPIRE', KEYS[1], ttl)
redis.call('PEXPIRE', KEYS[2], ttl)
return {1, 0}
`;

export interface LogicFunctionRunLease {
  /** Frees the slot (idempotent; a failed release is harmless: the lease expires by itself). */
  release(): Promise<void>;
}

/**
 * Rate AND concurrency for every logic-function run (Test and AI tool). Called from the SERVICE (layer 2), so every
 * entry point is metered, not only an HTTP route.
 *
 *   rate        — the repository's EXPENSIVE token buckets (`ExpensiveActionRateLimitService`, action
 *                 `logic-function-run`): 10 / user / min AND 30 / organisation / min, debited together; 429 / 503.
 *   concurrency — `LOGIC_FUNCTION_LEASE_SCRIPT`: ≤ 2 runs in flight per actor and ≤ 5 per organisation, across every API
 *                 and Worker process; 429 CONCURRENCY_LIMIT.
 *
 * FAIL CLOSED: a Redis error, timeout or unexpected reply is a 503, never "allowed". Keys are namespaced and hashed: no
 * id appears in a key name. The rate is checked first (a refused run never takes a slot).
 * Twenty reference (behaviour only): its executor spends one per-workspace token before a run; Crewflow adds the
 * per-actor bucket and the in-flight cap so one member cannot drain the organisation's allowance.
 */
@Injectable()
export class LogicFunctionExecutionThrottleService {
  private readonly logger = new Logger(LogicFunctionExecutionThrottleService.name);

  constructor(
    private readonly rate: ExpensiveActionRateLimitService,
    private readonly redis: AuthCacheRedisClientProvider,
    private readonly env: EnvironmentService,
  ) {}

  async admit(actor: { userId: string; organisationId: string }): Promise<LogicFunctionRunLease> {
    await this.rate.admit(LOGIC_FUNCTION_RATE_ACTION, actor);
    const keys = [this.keyFor('user', actor.userId), this.keyFor('organisation', actor.organisationId)];
    const leaseId = randomUUID();
    let reply: unknown;
    try {
      reply = await this.redis.client.eval(LOGIC_FUNCTION_LEASE_SCRIPT, keys.length, ...keys, leaseId, String(LOGIC_FUNCTION_LEASE_TTL_MS), String(LOGIC_FUNCTION_CONCURRENCY.perActor), String(LOGIC_FUNCTION_CONCURRENCY.perOrganisation));
    } catch {
      // Never log the Redis error text (it can carry the connection URL); a fixed line only.
      this.logger.warn('logic-function lease limiter unavailable (Redis); refused with 503');
      throw new LogicFunctionLimiterUnavailableException();
    }
    if (!Array.isArray(reply) || reply.length !== 2) {
      this.logger.warn('logic-function lease limiter returned an unexpected reply; refused with 503');
      throw new LogicFunctionLimiterUnavailableException();
    }
    if (Number(reply[0]) !== 1) throw new LogicFunctionConcurrencyException();
    let released = false;
    return {
      release: async () => {
        if (released) return;
        released = true;
        await Promise.all(keys.map((k) => this.redis.client.zrem(k, leaseId))).catch(() => undefined);
      },
    };
  }

  /** Exposed for tests: the exact key a lease set uses. */
  keyFor(scope: 'user' | 'organisation', identifier: string): string {
    const digest = createHash('sha256').update(identifier).digest('hex');
    return `crewflow:${this.env.get('NODE_ENV')}:logic-function-lease:${scope}:${digest}`;
  }
}
