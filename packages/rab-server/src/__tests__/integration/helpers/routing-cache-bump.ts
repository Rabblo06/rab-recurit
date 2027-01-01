import Redis from 'ioredis';

/**
 * Test-side only (the integration suites' Jest environments, never product code; it lives under __tests__ in both rab-server
 * and rab-worker, the same function twice, because the worker reads @rab/server from its build, which has no __tests__).
 * Owner decision 1 Jan 2027 12:30: the workspace routing cache (WORKSPACE_METADATA_CACHE_ENABLED) is ON by default, so the
 * test suites run with it on. Their fixture cleanup drops workspace schemas and registry rows with raw SQL behind the
 * application's back, which is exactly the "manual registry or schema change" the D-3 runbook answers with
 * `cache:flush entitycache` (THREAT-MODEL.md, D-3): without it, a later file's Worker discovery cycle resolves a dropped
 * fixture workspace from a cached READY route and fails with 42P01 instead of the registry-missing refusal.
 *
 * This does what that flush does for exactly the dropped workspaces, in every logical Redis database (several suites move
 * their app to their own database index, e.g. helpers/email-reliability-env.ts uses /9, so a route can be cached in any of
 * them): where a dropped workspace has a cached `workspace_schema_resolution` value under its current epoch, INCR that epoch
 * (the per-workspace key CoreEntityCacheService builds), and then INCR that database's global routing epoch
 * (`workspace_schema_map:all`, stamped into every cached route). The next lookup reads PostgreSQL. It only ever INCRs keys
 * under `crewflow:<NODE_ENV>:entitycache:`, only in a database that held such a route, and deletes nothing. A Redis error
 * rejects; the caller reports it by code and never fails the file's results on it.
 */
export async function bumpFixtureRoutingCache(workspaceIds: readonly string[], env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const url = env.REDIS_URL?.trim();
  if (!url || workspaceIds.length === 0) return;
  const nodeEnv = env.NODE_ENV || 'test';
  const prefix = `crewflow:${nodeEnv}:entitycache:`;
  const base = url.replace(/\/\d+$/, '');
  for (let db = 0; db < 16; db++) {
    const redis = new Redis(`${base}/${db}`, {
      lazyConnect: true,
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
      connectTimeout: 5_000,
      commandTimeout: 5_000,
      disableClientInfo: true,
    });
    redis.on('error', () => undefined);
    try {
      try {
        await redis.connect();
      } catch (error) {
        // A server with fewer logical databases refuses the SELECT: the databases above it do not exist.
        if (db > 0 && /DB index is out of range/i.test((error as Error).message ?? '')) break;
        throw error;
      }
      let bumped = 0;
      for (const id of workspaceIds) {
        const epochKey = `${prefix}workspace_schema_resolution:${id}:epoch`;
        const epoch = (await redis.get(epochKey)) ?? '0';
        if ((await redis.exists(`${prefix}workspace_schema_resolution:${id}:v${epoch}`)) === 1) {
          await redis.incr(epochKey);
          bumped++;
        }
      }
      if (bumped > 0) await redis.incr(`${prefix}workspace_schema_map:all:epoch`);
    } catch (error) {
      throw Object.assign(new Error('routing cache bump incomplete'), { code: (error as { code?: string }).code ?? 'ROUTING_CACHE_BUMP_FAILED' });
    } finally {
      redis.disconnect();
    }
  }
}
