import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

import { QUEUE_PRODUCER_REDIS_OPTIONS } from './queue-producer-connection';
import { QUEUE_CONNECTION_REDIS_OPTIONS, REQUEST_PATH_CACHE_REDIS_OPTIONS } from './redis-connection-profiles';

/**
 * Owner decision R7 (2026-12-19): ioredis must not send CLIENT SETINFO on connect. The restricted ACL user (`crewflow`)
 * does not allow it, and the decision is to switch it off rather than widen the user. Every production client
 * construction (`new Redis(...)`) in rab-server and rab-worker either sets `disableClientInfo: true` or spreads one of the
 * three shared profiles, which set it, and none sets `disableClientInfo: false` after the spread. `client.duplicate(...)`
 * inherits the parent's options, so it needs nothing. The scan covers `new Redis(`, `new IORedis(` and `new Cluster(` (and
 * `new Redis.Cluster(`), and refuses importing ioredis's default export under any other name, so a renamed constructor
 * cannot slip past it. The restricted-ACL CI job switches SETINFO off for test clients too, so THIS spec is what holds the
 * application's clients to R7.
 */
const PROFILES = ['...REQUEST_PATH_CACHE_REDIS_OPTIONS', '...QUEUE_CONNECTION_REDIS_OPTIONS', '...QUEUE_PRODUCER_REDIS_OPTIONS'];

describe('every ioredis client switches off CLIENT SETINFO (owner decision R7)', () => {
  it('the three shared profiles set disableClientInfo', () => {
    for (const profile of [REQUEST_PATH_CACHE_REDIS_OPTIONS, QUEUE_CONNECTION_REDIS_OPTIONS, QUEUE_PRODUCER_REDIS_OPTIONS]) {
      expect(profile.disableClientInfo).toBe(true);
    }
  });

  it('every new Redis(...) in production code sets it or spreads a profile that does', () => {
    const packages = join(__dirname, '..', '..', '..', '..');
    const roots = [join(packages, 'rab-server', 'src'), join(packages, 'rab-worker', 'src')];
    const files: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) {
          if (name !== 'node_modules' && name !== '__tests__') walk(path);
        } else if (name.endsWith('.ts') && !name.endsWith('.spec.ts')) {
          files.push(path);
        }
      }
    };
    roots.forEach(walk);
    const sites: string[] = [];
    const offenders: string[] = [];
    for (const path of files) {
      const text = readFileSync(path, 'utf8');
      const name = relative(packages, path).split('\\').join('/');
      // ioredis's default export (or its Redis / Cluster named exports) under another local name would hide a construction.
      for (const m of text.matchAll(/import\s+([A-Za-z_$][\w$]*)\s*(?:,\s*\{[^}]*\})?\s+from\s+'ioredis'/g)) {
        if (m[1] !== 'Redis') offenders.push(`${name}: imports ioredis's default export as ${m[1]} (use Redis)`);
      }
      for (const m of text.matchAll(/import\s+(?:[A-Za-z_$][\w$]*\s*,\s*)?\{([^}]*)\}\s+from\s+'ioredis'/g)) {
        if (/\b(Redis|Cluster)\s+as\s+/.test(m[1])) offenders.push(`${name}: renames ioredis's Redis or Cluster on import`);
      }
      for (const match of text.matchAll(/\bnew (?:Redis|IORedis|Cluster|Redis\.Cluster)\(/g)) {
        const lineStart = text.lastIndexOf('\n', match.index!) + 1;
        if (/^\s*(\*|\/\/|\/\*)/.test(text.slice(lineStart, match.index!))) continue; // a comment naming the call, not a call
        // The call's text up to its closing parenthesis (calls here are short; the depth count handles nested calls).
        let depth = 0;
        let end = match.index! + match[0].length - 1;
        for (; end < text.length; end += 1) {
          if (text[end] === '(') depth += 1;
          else if (text[end] === ')' && --depth === 0) break;
        }
        const call = text.slice(match.index!, end + 1);
        const line = text.slice(0, match.index!).split('\n').length;
        sites.push(`${name}:${line}`);
        if (!/disableClientInfo:\s*true/.test(call) && !PROFILES.some((p) => call.includes(p))) offenders.push(`${name}:${line}`);
        if (/disableClientInfo:\s*false/.test(call)) offenders.push(`${name}:${line} (disableClientInfo: false)`);
      }
    }
    expect(sites.length).toBeGreaterThanOrEqual(10); // the scan really sees the clients (not vacuous)
    expect(offenders).toEqual([]);
  });
});
