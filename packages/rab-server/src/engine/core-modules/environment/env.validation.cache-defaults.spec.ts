import { readFileSync } from 'fs';
import { join, resolve } from 'path';

import { validate } from './env.validation';

/**
 * Owner decision 1 Jan 2027 12:30 ("caches on by default, like Twenty"; replaces H204 "session cache off for 2 Jan"):
 *   - the five Redis caches are ON by default: in the code, in the production and external-db compose files
 *     (`${KEY:-true}`), and in the runtime.env template of the DigitalOcean stack (docker-compose.image.yml commits none of
 *     them, so runtime.env decides there);
 *   - every switch stays a working EMERGENCY OFF: `KEY=false` turns exactly that cache off;
 *   - METADATA_L1_CACHE_ENABLED stays OFF (the owner's "if L1 has a known risk, leave only L1 off"): flushEntityCache (the
 *     upgrade / block / cutover epoch bump and `cache:flush entitycache`) never reaches a running process's in-memory L1
 *     (THREAT-MODEL.md, "caches on by default").
 * Review M-1 of #636 (owner decision): AUTH_CONTEXT_CACHE_ENABLED stays OFF too, for known gap A-1 (the version vector's
 * role term is SUM(permission_version)); the four others default on.
 * The integration suites run with this code default, so CI exercises the cached paths.
 */
const base = { DATABASE_URL: 'postgres://rab:rab@localhost:5432/rab', REDIS_URL: 'redis://localhost:6379', APP_SECRET: 'a'.repeat(32) };
const DOCKER = resolve(__dirname, '../../../../../rab-docker');

const ON_BY_DEFAULT = [
  'USER_SESSION_CACHE_ENABLED',
  'CORE_ENTITY_CACHE_ENABLED',
  'WORKSPACE_METADATA_CACHE_ENABLED',
  'NOTIFICATION_UNREAD_CACHE_ENABLED',
] as const;
const L1 = 'METADATA_L1_CACHE_ENABLED';
/** Review M-1 of #636 (owner decision): stays off for known gap A-1 (sc08 "BLOCKER A-1"). */
const AUTH_CONTEXT = 'AUTH_CONTEXT_CACHE_ENABLED';

const activeLines = (file: string) =>
  readFileSync(join(DOCKER, file), 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'));

describe('caches on by default (owner 1 Jan 2027 12:30), each switch an emergency off, L1 off', () => {
  it('the validated environment turns the four caches on when nothing is set, and keeps L1 and AUTH_CONTEXT off', () => {
    const env = validate({ ...base }) as unknown as Record<string, unknown>;
    for (const key of ON_BY_DEFAULT) expect({ key, value: env[key] }).toEqual({ key, value: true });
    expect(env[L1]).toBe(false);
    expect(env[AUTH_CONTEXT]).toBe(false);
  });

  it.each(ON_BY_DEFAULT)('%s=false switches that cache off and leaves the other three on (the emergency off)', (key) => {
    const env = validate({ ...base, [key]: 'false' }) as unknown as Record<string, unknown>;
    expect(env[key]).toBe(false);
    for (const other of ON_BY_DEFAULT.filter((k) => k !== key)) expect({ other, value: env[other] }).toEqual({ other, value: true });
  });

  it.each(['docker-compose.production.yml', 'docker-compose.external-db.yml'])('%s defaults the four to true and L1 and AUTH_CONTEXT to false, never a literal', (file) => {
    const lines = activeLines(file);
    for (const key of ON_BY_DEFAULT) expect(lines.filter((l) => l.startsWith(`${key}:`))).toEqual([`${key}: \${${key}:-true}`]);
    expect(lines.filter((l) => l.startsWith(`${L1}:`))).toEqual([`${L1}: \${${L1}:-false}`]);
    expect(lines.filter((l) => l.startsWith(`${AUTH_CONTEXT}:`))).toEqual([`${AUTH_CONTEXT}: \${${AUTH_CONTEXT}:-false}`]);
  });

  // A committed `environment:` line overrides the env_file (runtime.env / rab-server/.env), which would silently defeat the
  // emergency off there (security review of #636).
  it.each(['docker-compose.image.yml', 'digitalocean/docker-compose.digitalocean.yml', 'docker-compose.yml'])(
    '%s commits none of the six, so the env file decides and its emergency off works',
    (file) => {
      const lines = activeLines(file);
      for (const key of [...ON_BY_DEFAULT, L1, AUTH_CONTEXT]) expect({ file, key, lines: lines.filter((l) => l.startsWith(`${key}:`)) }).toEqual({ file, key, lines: [] });
    },
  );

  it('the runtime.env template sets the four to true, leaves L1 and AUTH_CONTEXT unset, and keeps the snapshot cache off', () => {
    const lines = activeLines('env/runtime.env.example');
    for (const key of ON_BY_DEFAULT) expect(lines.filter((l) => l.startsWith(`${key}=`))).toEqual([`${key}=true`]);
    expect(lines.filter((l) => l.startsWith(`${L1}=`))).toEqual([]);
    expect(lines.filter((l) => l.startsWith(`${AUTH_CONTEXT}=`))).toEqual([]);
    // USER_SESSION_SNAPSHOT_CACHE_ENABLED=true would make USER_SESSION_CACHE_ENABLED=false (the emergency off) refuse to boot.
    const snapshot = lines.filter((l) => l.startsWith('USER_SESSION_SNAPSHOT_CACHE_ENABLED='));
    expect(snapshot.every((l) => l === 'USER_SESSION_SNAPSHOT_CACHE_ENABLED=false')).toBe(true);
  });

  it('the session cache emergency off boots when the snapshot cache is off, and the pairing rule is still enforced', () => {
    expect(validate({ ...base, USER_SESSION_CACHE_ENABLED: 'false' }).USER_SESSION_CACHE_ENABLED).toBe(false);
    expect(() => validate({ ...base, USER_SESSION_CACHE_ENABLED: 'false', USER_SESSION_SNAPSHOT_CACHE_ENABLED: 'true' })).toThrow(
      /USER_SESSION_SNAPSHOT_CACHE_ENABLED=true requires USER_SESSION_CACHE_ENABLED=true/,
    );
  });
});
