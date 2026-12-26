import { validate } from './env.validation';

/** BUG-001: the cookie SameSite policy and the edge Worker secret are validated at boot (fail closed). */
const base = { PG_DATABASE_URL: 'postgres://rab:rab@localhost:5432/rab', REDIS_URL: 'redis://localhost:6379', APP_SECRET: 'a'.repeat(32) };

describe('BUG-001 environment variables', () => {
  it('AUTH_COOKIE_SAME_SITE defaults to lax and accepts exactly lax, strict, none', () => {
    expect(validate({ ...base }).AUTH_COOKIE_SAME_SITE).toBe('lax');
    expect(validate({ ...base, AUTH_COOKIE_SAME_SITE: '' }).AUTH_COOKIE_SAME_SITE).toBe('lax'); // blank = unset
    for (const value of ['lax', 'strict', 'none'] as const) expect(validate({ ...base, AUTH_COOKIE_SAME_SITE: value }).AUTH_COOKIE_SAME_SITE).toBe(value);
  });

  it.each(['Lax', 'NONE', 'off', 'true', ' lax'])('AUTH_COOKIE_SAME_SITE=%p refuses to boot', (value) => {
    expect(() => validate({ ...base, AUTH_COOKIE_SAME_SITE: value })).toThrow(/AUTH_COOKIE_SAME_SITE/);
  });

  it('CREWFLOW_EDGE_PROXY_SECRET is optional and, when set, at least 32 URL-safe characters', () => {
    expect(validate({ ...base }).CREWFLOW_EDGE_PROXY_SECRET).toBeUndefined();
    expect(validate({ ...base, CREWFLOW_EDGE_PROXY_SECRET: '' }).CREWFLOW_EDGE_PROXY_SECRET).toBeUndefined(); // compose's `${...:-}`
    expect(validate({ ...base, CREWFLOW_EDGE_PROXY_SECRET: 'ab12'.repeat(16) }).CREWFLOW_EDGE_PROXY_SECRET).toBe('ab12'.repeat(16));
    expect(validate({ ...base, CREWFLOW_EDGE_PROXY_SECRET: 'A-b_9'.repeat(8) }).CREWFLOW_EDGE_PROXY_SECRET).toBe('A-b_9'.repeat(8));
  });

  it.each([
    ['too short', 'a'.repeat(31)],
    ['a space', `${'a'.repeat(32)} b`],
    ['a comma (would be split by a proxy)', `${'a'.repeat(32)},b`],
    ['a newline', `${'a'.repeat(32)}\nb`],
  ])('CREWFLOW_EDGE_PROXY_SECRET with %s refuses to boot, and the message never echoes the value', (_label, value) => {
    let message = '';
    try {
      validate({ ...base, CREWFLOW_EDGE_PROXY_SECRET: value });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/CREWFLOW_EDGE_PROXY_SECRET/);
    expect(message).not.toContain(value);
  });
});
