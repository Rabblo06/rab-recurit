/**
 * Step 6, owner decision 5c (2026-12-18): a public Redis needs rediss:// WITH certificate checking. ioredis and Node verify
 * the chain and the host name by default; this guard keeps the code from ever switching that off. Every production source
 * file of rab-server and rab-worker that uses ioredis (or BullMQ, which takes an ioredis connection) must not set
 * `rejectUnauthorized`, `checkServerIdentity` or `NODE_TLS_REJECT_UNAUTHORIZED`, and must not pass its own `tls` option, so
 * the only way to TLS is the URL's rediss:// scheme with Node's verifying defaults (the URL's query string is refused in
 * production: redis-connection-profiles.ts, redisUrlProductionProblem).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

const ROOTS = [path.resolve(__dirname, '../..'), path.resolve(__dirname, '../../../../rab-worker/src')];

function productionFiles(root: string): string[] {
  if (!fs.existsSync(root)) return [];
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!['node_modules', 'dist', '__tests__', '__mocks__'].includes(entry.name)) walk(full);
      } else if (entry.name.endsWith('.ts') && !/\.(spec|test)\.ts$/.test(entry.name) && !entry.name.endsWith('.d.ts')) {
        out.push(full);
      }
    }
  };
  walk(root);
  return out;
}

// Setting an option or the variable, not mentioning it: redis-connection-profiles.ts names NODE_TLS_REJECT_UNAUTHORIZED in
// the very check that refuses it.
const WEAKENING = [
  /\brejectUnauthorized\s*:/,
  /\bcheckServerIdentity\s*:/,
  /\btls\s*:/,
  /process\.env\.NODE_TLS_REJECT_UNAUTHORIZED\s*=(?!=)/,
  /\[\s*['"]NODE_TLS_REJECT_UNAUTHORIZED['"]\s*\]\s*=(?!=)/,
];

describe('Redis TLS is never weakened in code (owner decision 5c)', () => {
  const redisFiles = ROOTS.flatMap(productionFiles)
    .map((file) => ({ file, text: fs.readFileSync(file, 'utf8') }))
    .filter((f) => /from\s+['"](ioredis|bullmq)['"]/.test(f.text));

  it('finds the Redis clients (the scan itself works)', () => {
    expect(redisFiles.length).toBeGreaterThan(20);
  });

  it('no Redis-using file switches certificate checking off or passes its own tls option', () => {
    const offenders = redisFiles
      .filter((f) => WEAKENING.some((re) => re.test(f.text)))
      .map((f) => path.relative(path.resolve(__dirname, '../../../..'), f.file).split(path.sep).join('/'));
    expect(offenders).toEqual([]);
  });
});
