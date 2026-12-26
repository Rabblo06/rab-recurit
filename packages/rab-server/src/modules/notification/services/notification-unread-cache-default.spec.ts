import { readdirSync, readFileSync } from 'fs';
import { join, resolve } from 'path';

import { validate } from '../../../engine/core-modules/environment/env.validation';
import { EnvironmentService } from '../../../engine/core-modules/environment/environment.service';
import { AuthCacheRedisClientProvider } from '../../../engine/core-modules/auth/services/auth-cache-redis-client.provider';
import { NotificationUnreadCacheService } from './notification-unread-cache.service';

/**
 * Owner 2026-12-22 (PR #439): "NOTIFICATION_UNREAD_CACHE_ENABLED stays false by default." Pinned at every layer that could
 * turn it on without a deliberate deployment decision: the validated environment (unset or empty = false), the service
 * (reads that value, nothing else), and every compose file (`${NOTIFICATION_UNREAD_CACHE_ENABLED:-false}`, never a literal
 * true). The strict true/false parsing itself is env.validation.strict-booleans.spec.ts.
 */
const base = { PG_DATABASE_URL: 'postgres://rab:rab@localhost:5432/rab', REDIS_URL: 'redis://localhost:6379', APP_SECRET: 'a'.repeat(32) };
const DOCKER = resolve(__dirname, '../../../../../rab-docker');

describe('NOTIFICATION_UNREAD_CACHE_ENABLED stays false by default', () => {
  it('the validated environment defaults to false (unset and empty), and only an explicit true turns it on', () => {
    expect(validate({ ...base }).NOTIFICATION_UNREAD_CACHE_ENABLED).toBe(false);
    expect(validate({ ...base, NOTIFICATION_UNREAD_CACHE_ENABLED: '' }).NOTIFICATION_UNREAD_CACHE_ENABLED).toBe(false);
    expect(validate({ ...base, NOTIFICATION_UNREAD_CACHE_ENABLED: 'true' }).NOTIFICATION_UNREAD_CACHE_ENABLED).toBe(true);
  });

  it('the cache service is off when the variable is not set', () => {
    const env = { get: (key: string) => (validate({ ...base }) as unknown as Record<string, unknown>)[key] } as unknown as EnvironmentService;
    expect(new NotificationUnreadCacheService({} as AuthCacheRedisClientProvider, env).isEnabled()).toBe(false);
  });

  it('every compose file that passes it defaults it to false and none sets it to true', () => {
    const compose = readdirSync(DOCKER).filter((name) => /^docker-compose.*\.ya?ml$/.test(name));
    expect(compose.length).toBeGreaterThan(0);
    const lines = compose.flatMap((name) =>
      readFileSync(join(DOCKER, name), 'utf8')
        .split('\n')
        .filter((line) => line.includes('NOTIFICATION_UNREAD_CACHE_ENABLED') && !line.trim().startsWith('#'))
        .map((line) => ({ file: name, value: line.trim() })),
    );
    expect(lines.map((l) => l.file)).toEqual(expect.arrayContaining(['docker-compose.yml', 'docker-compose.production.yml']));
    for (const line of lines) {
      expect(line).toEqual({ file: line.file, value: 'NOTIFICATION_UNREAD_CACHE_ENABLED: ${NOTIFICATION_UNREAD_CACHE_ENABLED:-false}' });
    }
  });
});
