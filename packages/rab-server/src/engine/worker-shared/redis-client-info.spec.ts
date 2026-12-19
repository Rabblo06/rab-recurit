import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

import { QUEUE_PRODUCER_REDIS_OPTIONS } from './queue-producer-connection';
import { QUEUE_CONNECTION_REDIS_OPTIONS, REQUEST_PATH_CACHE_REDIS_OPTIONS } from './redis-connection-profiles';

/**
 * Owner decision R7 (2026-12-19): ioredis must not send CLIENT SETINFO on connect. The restricted ACL user (`crewflow`)
 * does not allow it, and the decision is to switch it off rather than widen the user. Every production client
 * construction (`new Redis(...)`) in rab-server and rab-worker either sets `disableClientInfo: true` or spreads one of the
 * three shared profiles, which set it. `client.duplicate(...)` inherits the parent's options, so it needs nothing.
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
      for (const match of text.matchAll(/\bnew Redis\(/g)) {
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
      }
    }
    expect(sites.length).toBeGreaterThanOrEqual(10); // the scan really sees the clients (not vacuous)
    expect(offenders).toEqual([]);
  });
});
