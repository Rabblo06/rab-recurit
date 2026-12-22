import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * BUG-001 (audit 2026-12-19, L1): the static front's security headers.
 * - public/_headers (the Cloudflare Worker's static assets) carries the CSP that used to live only in vercel.json, with
 *   connect-src 'self': the web app calls the API on its own address (/rest/v1), nothing else.
 * - vercel.json must never answer /rest/* with the SPA's index.html (a 200 HTML page for every API call): its SPA rewrite
 *   excludes /rest/, and its CSP no longer names the old API host.
 */
const FRONT_ROOT = join(__dirname, '..', '..', '..');
const headersFile = readFileSync(join(FRONT_ROOT, 'public', '_headers'), 'utf8');
const vercel = JSON.parse(readFileSync(join(FRONT_ROOT, 'vercel.json'), 'utf8')) as {
  rewrites: Array<{ source: string; destination: string }>;
  headers: Array<{ source: string; headers: Array<{ key: string; value: string }> }>;
};

/** Header name → value for the `/*` block of a Cloudflare `_headers` file (comments ignored). */
function headersFor(text: string, path: string): Record<string, string> {
  const out: Record<string, string> = {};
  let current = '';
  for (const line of text.split('\n')) {
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue;
    if (!/^\s/.test(line)) {
      current = line.trim();
      continue;
    }
    const m = /^\s+([A-Za-z-]+):\s*(.+?)\s*$/.exec(line);
    if (m && current === path) out[m[1]!.toLowerCase()] = m[2]!;
  }
  return out;
}

function directives(csp: string): Record<string, string> {
  return Object.fromEntries(
    csp
      .split(';')
      .map((d) => d.trim())
      .filter(Boolean)
      .map((d) => {
        const [name, ...rest] = d.split(/\s+/);
        return [name!, rest.join(' ')];
      }),
  );
}

/** Vercel's `source` is a path-to-regexp pattern; these sources are plain regex groups, anchored like Vercel anchors them. */
const rewriteMatches = (source: string, path: string) => new RegExp(`^${source}$`).test(path);

describe('BUG-001: Cloudflare _headers carries the CSP', () => {
  const h = headersFor(headersFile, '/*');
  const csp = directives(h['content-security-policy'] ?? '');

  it('connect-src is self only (same-origin API), and the framing / plugin / base locks are on', () => {
    expect(csp['connect-src']).toBe("'self'");
    expect(csp['default-src']).toBe("'self'");
    expect(csp['script-src']).toBe("'self'");
    expect(csp['object-src']).toBe("'none'");
    expect(csp['frame-ancestors']).toBe("'none'");
    expect(csp['base-uri']).toBe("'self'");
  });

  it('the other security headers are present', () => {
    expect(h['x-content-type-options']).toBe('nosniff');
    expect(h['x-frame-options']).toBe('DENY');
    expect(h['strict-transport-security']).toMatch(/^max-age=\d+/);
    expect(h['permissions-policy']).toContain('camera=()');
    expect(h['referrer-policy']).toBe('strict-origin-when-cross-origin');
  });
});

describe('BUG-001: vercel.json never answers /rest/* with the SPA', () => {
  const spa = vercel.rewrites.filter((r) => r.destination === '/index.html');

  it('the SPA fallback still serves deep links', () => {
    expect(spa.some((r) => rewriteMatches(r.source, '/settings/profile'))).toBe(true);
    expect(spa.some((r) => rewriteMatches(r.source, '/activate-account'))).toBe(true);
  });

  it.each(['/rest/v1/auth/me', '/rest/v1/auth/refresh', '/rest/'])('%s is not rewritten to index.html', (path) => {
    expect(spa.some((r) => rewriteMatches(r.source, path))).toBe(false);
  });

  it('the Vercel CSP no longer names the old API host, and the referrer policy matches _headers', () => {
    const all = vercel.headers.flatMap((b) => b.headers);
    const csp = directives(all.find((x) => x.key === 'Content-Security-Policy')!.value);
    expect(csp['connect-src']).toBe("'self'");
    expect(all.find((x) => x.key === 'Referrer-Policy')!.value).toBe('strict-origin-when-cross-origin');
  });
});
