import type Redis from 'ioredis';

/**
 * Phase X Part 2, X2.4: the ONLY Redis surface the health indicators get — read commands, nothing else (owner:
 * "read-only Redis/DB calls only"). Typed as a `Pick` so an indicator that tries `set`, `del`, `eval` or a pipeline does
 * not compile; `admin-health-indicators.integration.spec.ts` also checks every command that reaches Redis against the
 * server's own `COMMAND INFO` flags (no `write` flag allowed).
 */
/**
 * Step 6: `lindex` + `hget` (both read-only) read the oldest waiting job's enqueue time for the Worker card. Recruit §9:
 * `zrange` (read-only) reads the head of a fair queue's `prioritized` set, where its waiting jobs now are.
 */
export type HealthRedisReader = Pick<Redis, 'info' | 'get' | 'hgetall' | 'hget' | 'llen' | 'lindex' | 'zcard' | 'zrange'>;
