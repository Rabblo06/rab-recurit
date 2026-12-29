import type Redis from 'ioredis';

/**
 * The URL a Worker test uses for its OWN setup commands that the restricted `crewflow` ACL user may not run (FLUSHDB).
 * In ci-worker `restricted-redis-acl` (owner answers 2026-12-19 R1/R2/R7) it is TEST_REDIS_ADMIN_URL, a CI-only `citest`
 * user limited to those commands (packages/rab-docker/scripts/ci-restricted-redis.cjs); everywhere else it is REDIS_URL.
 * The application under test always uses REDIS_URL (crewflow); the app user is never widened for a test.
 *
 * It always names the SAME logical database as REDIS_URL. Some suites move REDIS_URL to their own database index
 * (helpers/timer-triggers-env.ts: `/11`, `/12`); an admin URL left on db 0 would flush db 0 and leave the application's
 * keys in place (the dq4b "Redis wipe" that silently did nothing, 2026-12-19). `wipeTestRedis` also refuses that case.
 */
export function testRedisAdminUrl(): string {
  const appUrl = process.env.REDIS_URL;
  if (!appUrl) throw new Error('REDIS_URL is not set');
  const adminUrl = process.env.TEST_REDIS_ADMIN_URL;
  if (!adminUrl) return appUrl;
  return withDatabaseOf(adminUrl, appUrl);
}

/** `url` with `source`'s database path (`/N`, or none for db 0). Error messages never contain either URL. */
function withDatabaseOf(url: string, source: string): string {
  let target: URL;
  let from: URL;
  try {
    target = new URL(url);
    from = new URL(source);
  } catch {
    throw new Error('TEST_REDIS_ADMIN_URL or REDIS_URL is not a valid URL');
  }
  target.pathname = from.pathname;
  return target.toString();
}

/** The logical database a connection is on, from CLIENT INFO (allowed for both crewflow and citest). */
async function databaseOf(client: Redis, label: string): Promise<number> {
  const info = String(await client.call('CLIENT', 'INFO'));
  const match = /(?:^|\s)db=(\d+)(?:\s|$)/.exec(info);
  if (!match) throw new Error(`test Redis wipe: CLIENT INFO on the ${label} connection named no database`);
  return Number(match[1]);
}

/**
 * Empties the application's Redis database, or throws. The wipe runs through `admin` (testRedisAdminUrl), and only after
 * CLIENT INFO proves `admin` and `app` (a REDIS_URL client) are on the same database; FLUSHDB must reply OK. It never
 * silently flushes some other database.
 */
export async function wipeTestRedis(admin: Redis, app: Redis): Promise<void> {
  const [adminDb, appDb] = await Promise.all([databaseOf(admin, 'admin'), databaseOf(app, 'application')]);
  if (adminDb !== appDb) {
    throw new Error(`test Redis wipe refused: the admin connection is on db ${adminDb} but the application is on db ${appDb}; FLUSHDB would not touch the application's keys`);
  }
  const reply = await admin.flushdb();
  if (reply !== 'OK') throw new Error(`test Redis wipe: FLUSHDB replied ${String(reply)}, not OK`);
}

/**
 * Every key matching `pattern`, by SCAN (cursor loop), never KEYS: the restricted `crewflow` user may not run KEYS. The same
 * helper as rab-server's helpers/test-redis.ts `scanKeys`.
 */
export async function scanKeys(client: Redis, pattern: string): Promise<string[]> {
  const found = new Set<string>();
  let cursor = '0';
  do {
    const [next, batch] = await client.scan(cursor, 'MATCH', pattern, 'COUNT', 500);
    cursor = next;
    for (const key of batch) found.add(key);
  } while (cursor !== '0');
  return [...found];
}
