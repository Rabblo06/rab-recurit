import { readdirSync, readFileSync } from 'fs';
import { join, resolve } from 'path';

import { validate } from '../../../engine/core-modules/environment/env.validation';
import { EnvironmentService } from '../../../engine/core-modules/environment/environment.service';
import { AuthCacheRedisClientProvider } from '../../../engine/core-modules/auth/services/auth-cache-redis-client.provider';
import { NotificationUnreadCacheService } from './notification-unread-cache.service';

/**
 * Owner decision 1 Jan 2027 12:30 ("caches on by default, like Twenty"; replaces the 2026-12-22 PR #439 rule "stays false by
 * default"): NOTIFICATION_UNREAD_CACHE_ENABLED is ON by default and `false` stays a working emergency off. Pinned at every
 * layer: the validated environment (unset or empty = true, explicit false = false), the service (reads that value, nothing
 * else), and every compose file that commits it (`${NOTIFICATION_UNREAD_CACHE_ENABLED:-true}`, never a literal value, so the
 * environment can still switch it off). The strict true/false parsing itself is env.validation.strict-booleans.spec.ts.
 */
const base = { DATABASE_URL: 'postgres://rab:rab@localhost:5432/rab', REDIS_URL: 'redis://localhost:6379', APP_SECRET: 'a'.repeat(32) };
const DOCKER = resolve(__dirname, '../../../../../rab-docker');

describe('NOTIFICATION_UNREAD_CACHE_ENABLED is on by default, with false as the emergency off', () => {
  it('the validated environment defaults to true (unset and empty), and an explicit false turns it off', () => {
    expect(validate({ ...base }).NOTIFICATION_UNREAD_CACHE_ENABLED).toBe(true);
    expect(validate({ ...base, NOTIFICATION_UNREAD_CACHE_ENABLED: '' }).NOTIFICATION_UNREAD_CACHE_ENABLED).toBe(true);
    expect(validate({ ...base, NOTIFICATION_UNREAD_CACHE_ENABLED: 'true' }).NOTIFICATION_UNREAD_CACHE_ENABLED).toBe(true);
    expect(validate({ ...base, NOTIFICATION_UNREAD_CACHE_ENABLED: 'false' }).NOTIFICATION_UNREAD_CACHE_ENABLED).toBe(false);
  });

  it('the cache service is on when the variable is not set, and off when it is false (the emergency off)', () => {
    const serviceFor = (vars: Record<string, string>) => {
      const validated = validate({ ...base, ...vars }) as unknown as Record<string, unknown>;
      const env = { get: (key: string) => validated[key] } as unknown as EnvironmentService;
      return new NotificationUnreadCacheService({} as AuthCacheRedisClientProvider, env);
    };
    expect(serviceFor({}).isEnabled()).toBe(true);
    expect(serviceFor({ NOTIFICATION_UNREAD_CACHE_ENABLED: 'false' }).isEnabled()).toBe(false);
  });

  it('every compose file that passes it defaults it to true and none pins a literal value', () => {
    const compose = readdirSync(DOCKER).filter((name) => /^docker-compose.*\.ya?ml$/.test(name));
    expect(compose.length).toBeGreaterThan(0);
    const lines = compose.flatMap((name) =>
      readFileSync(join(DOCKER, name), 'utf8')
        .split('\n')
        .filter((line) => line.includes('NOTIFICATION_UNREAD_CACHE_ENABLED') && !line.trim().startsWith('#'))
        .map((line) => ({ file: name, value: line.trim() })),
    );
    // docker-compose.yml and docker-compose.image.yml no longer commit it: their env_file decides (a committed line would
    // override it and defeat the emergency off; env.validation.cache-defaults.spec.ts pins that they stay without it).
    expect(lines.map((l) => l.file)).toEqual(expect.arrayContaining(['docker-compose.production.yml', 'docker-compose.external-db.yml']));
    for (const line of lines) {
      expect(line).toEqual({ file: line.file, value: 'NOTIFICATION_UNREAD_CACHE_ENABLED: ${NOTIFICATION_UNREAD_CACHE_ENABLED:-true}' });
    }
  });
});
