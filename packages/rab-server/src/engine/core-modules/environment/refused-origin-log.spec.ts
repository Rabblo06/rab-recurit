import { RefusedOriginLog, REFUSED_ORIGIN_LOG_CAP, REFUSED_ORIGIN_MAX_LENGTH } from './refused-origin-log';
import { EnvironmentService } from './environment.service';
import { EnvironmentVariables } from './environment-variables';

describe('BUG-001: each refused origin is logged once, in bounded memory', () => {
  it('logs the first refusal of an origin and not the repeats; a missing Origin is never logged', () => {
    const lines: string[] = [];
    const log = new RefusedOriginLog((l) => lines.push(l));
    log.note('https://evil.example');
    log.note('https://evil.example');
    log.note('null');
    log.note('null');
    log.note(undefined);
    log.note(null);
    log.note('');
    expect(lines).toEqual([
      'refused untrusted Origin "https://evil.example" (logged once per origin)',
      'refused untrusted Origin "null" (logged once per origin)',
    ]);
  });

  it('stops remembering at the cap and says so exactly once (no unbounded memory, no log flood)', () => {
    const lines: string[] = [];
    const log = new RefusedOriginLog((l) => lines.push(l), 3);
    for (let i = 0; i < 1000; i++) log.note(`https://o${i}.example`);
    expect(log.size).toBe(3);
    expect(lines).toHaveLength(4);
    expect(lines[3]).toMatch(/log is full \(3 distinct origins\)/);
    expect(REFUSED_ORIGIN_LOG_CAP).toBeLessThanOrEqual(1024);
  });

  it('truncates and JSON-quotes the attacker-chosen value (no forged log lines)', () => {
    const lines: string[] = [];
    const log = new RefusedOriginLog((l) => lines.push(l));
    log.note('https://a.example\n[auth] admin signed in');
    log.note(`https://${'x'.repeat(500)}.example`);
    expect(lines[0]).not.toContain('\n');
    expect(lines[0]).toContain('\\n');
    expect(lines[1].length).toBeLessThan(REFUSED_ORIGIN_MAX_LENGTH + 80);
  });

  it('EnvironmentService.isTrustedOrigin logs a refused origin once and never logs a trusted one', () => {
    const vars: Partial<EnvironmentVariables> = { CORS_ORIGINS: 'https://app.rab.com', NODE_ENV: 'production' };
    const env = new EnvironmentService({ get: (key: keyof EnvironmentVariables) => (vars as any)[key] } as any);
    const warn = jest.spyOn((EnvironmentService as any).logger, 'warn').mockImplementation(() => undefined);
    try {
      expect(env.isTrustedOrigin('https://app.rab.com')).toBe(true);
      expect(env.isTrustedOrigin('file://')).toBe(false);
      expect(env.isTrustedOrigin('file://')).toBe(false);
      expect(env.isTrustedOrigin('https://evil.example')).toBe(false);
      expect(env.isTrustedOrigin(undefined)).toBe(false);
      expect(warn.mock.calls.map((c) => c[0])).toEqual([
        'refused untrusted Origin "file://" (logged once per origin)',
        'refused untrusted Origin "https://evil.example" (logged once per origin)',
      ]);
    } finally {
      warn.mockRestore();
    }
  });
});
