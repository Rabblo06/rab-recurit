import Redis from 'ioredis';

/**
 * Test-side only (the integration suites' Jest environments, never product code; it lives under __tests__ in both rab-server
 * and rab-worker, the same function twice, because the worker reads @rab/server from its build, which has no __tests__). Owner decision 1 Jan 2027 12:30: the
 * workspace routing cache (WORKSPACE_METADATA_CACHE_ENABLED) is ON by default, so the test suites run with it on. Their
 * fixture cleanup drops workspace schemas and registry rows with raw SQL behind the application's back, which is exactly
 * the "manual registry or schema change" the D-3 runbook answers with `cache:flush entitycache` (THREAT-MODEL.md, D-3):
 * without it, a later file's Worker discovery cycle resolves a dropped fixture workspace from a cached READY route and
 * fails with 42P01 instead of the registry-missing refusal.
 *
 * This does what that flush does for exactly the dropped workspaces: INCR each one's `workspace_schema_resolution` epoch
 * (the per-workspace key CoreEntityCacheService builds) and the global routing epoch (`workspace_schema_map:all`, stamped
 * into every cached route), so every cached route to them is unreachable and the next lookup reads PostgreSQL. It only ever
 * INCRs keys under `crewflow:<NODE_ENV>:entitycache:` and deletes nothing. A Redis error rejects; the caller reports it by code
 * and never fails the file's results on it.
 */
export async function bumpFixtureRoutingCache(workspaceIds: readonly string[], env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const url = env.REDIS_URL?.trim();
  if (!url || workspaceIds.length === 0) return;
  const nodeEnv = env.NODE_ENV || 'test';
  const prefix = `crewflow:${nodeEnv}:entitycache:`;
  const redis = new Redis(url, { lazyConnect: true, maxRetriesPerRequest: 1, enableOfflineQueue: false, connectTimeout: 5_000, commandTimeout: 5_000, disableClientInfo: true });
  redis.on('error', () => undefined);
  try {
    await redis.connect();
    const pipeline = redis.pipeline();
    for (const id of workspaceIds) pipeline.incr(`${prefix}workspace_schema_resolution:${id}:epoch`);
    pipeline.incr(`${prefix}workspace_schema_map:all:epoch`);
    const results = (await pipeline.exec()) ?? [];
    const failed = results.filter(([error]) => error);
    if (failed.length > 0) throw Object.assign(new Error('routing cache bump incomplete'), { code: 'ROUTING_CACHE_BUMP_FAILED' });
  } finally {
    redis.disconnect();
  }
}
