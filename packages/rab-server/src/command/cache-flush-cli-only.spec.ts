/**
 * Step 6, owner decision 6 (2026-12-18): `cache:flush` is CLI ONLY — no HTTP route can reach it. Proven statically over
 * every production source file of rab-server and rab-worker (specs, tests and builds excluded):
 *  1. the flush code (the CLI command, cache-flush.ts, entity-cache-flush.ts) is imported only by the CLI and by the two
 *     start-up paths that bump the entity-cache epoch (deploy-prepare, migrate-on-start; entitycache only, no route);
 *  2. nothing outside src/command imports the CommandModule, the CLI entry or the cache:flush command, so AppModule (the HTTP
 *     application) and the Worker can never load the CacheFlushCommand;
 *  3. no controller or resolver (an HTTP / GraphQL route) imports any of it, directly or by name;
 *  4. the CommandModule is bootstrapped only by command/main.ts (nest-commander's CommandFactory), never by NestFactory.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

const SERVER_SRC = path.resolve(__dirname, '..');
const WORKER_SRC = path.resolve(__dirname, '../../../rab-worker/src');

function productionFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (['node_modules', 'dist', '__tests__', '__mocks__'].includes(entry.name)) continue;
        walk(full);
      } else if (/\.ts$/.test(entry.name) && !/\.(spec|test|integration\.spec)\.ts$/.test(entry.name) && !entry.name.endsWith('.d.ts')) {
        out.push(full);
      }
    }
  };
  walk(root);
  return out;
}

const rel = (file: string) => path.relative(SERVER_SRC, file).split(path.sep).join('/');
const FILES = [...productionFiles(SERVER_SRC), ...(fs.existsSync(WORKER_SRC) ? productionFiles(WORKER_SRC) : [])].map((file) => ({
  file,
  name: rel(file),
  text: fs.readFileSync(file, 'utf8'),
}));

/** Anything that reaches the flush: the modules by path, and the exported functions / classes by name. */
const FLUSH_REFERENCE = /cache-flush(\.command)?['"]|entity-cache-flush['"]|\b(runCacheFlush|runAuditedCacheFlush|deleteCacheNamespace|flushEntityCache|CacheFlushCommand)\b/;

describe('cache:flush is CLI only (owner decision 6)', () => {
  it('scans a realistic number of production files (the walk itself works)', () => {
    expect(FILES.length).toBeGreaterThan(500);
    expect(FILES.some((f) => f.name === 'command/cache-flush.command.ts')).toBe(true);
  });

  it('only the CLI and the two start-up epoch-bump paths reference the flush code', () => {
    const allowed = new Set([
      'command/cache-flush.command.ts',
      'command/command.module.ts',
      'database/typeorm/scripts/cache-flush.ts',
      'database/typeorm/scripts/migrate/entity-cache-flush.ts',
      // Start-up only (no route): entitycache epoch bump after migrations; deploy-prepare refuses every other namespace.
      'database/typeorm/scripts/deploy-prepare.ts',
      'database/typeorm/scripts/migrate/owner-login/migrate-on-start.ts',
    ]);
    const referencing = FILES.filter((f) => FLUSH_REFERENCE.test(f.text)).map((f) => f.name);
    expect(referencing.filter((name) => !allowed.has(name))).toEqual([]);
  });

  it('nothing outside src/command imports the CommandModule, the CLI entry or the cache:flush command', () => {
    const offenders = FILES.filter((f) => !f.name.startsWith('command/'))
      .filter((f) => /(?:from\s+|require\(\s*)['"][^'"]*command\/(?:command\.module|cache-flush\.command|main|index)['"]/.test(f.text))
      .map((f) => f.name);
    expect(offenders).toEqual([]);
  });

  it('no controller or resolver references the flush code', () => {
    const routes = FILES.filter((f) => /\.(controller|resolver)\.ts$/.test(f.name) || /@(Controller|Resolver)\(/.test(f.text));
    expect(routes.length).toBeGreaterThan(10);
    expect(routes.filter((f) => FLUSH_REFERENCE.test(f.text)).map((f) => f.name)).toEqual([]);
  });

  it('the CommandModule is bootstrapped only by command/main.ts with CommandFactory, and is not part of AppModule', () => {
    const importsCommandModule = /import\s*(?:type\s*)?\{[^}]*\bCommandModule\b[^}]*\}\s*from/;
    const bootstrappers = FILES.filter((f) => importsCommandModule.test(f.text) && !f.name.startsWith('command/')).map((f) => f.name);
    expect(bootstrappers).toEqual([]);
    const main = FILES.find((f) => f.name === 'command/main.ts')!;
    expect(main.text).toMatch(/CommandFactory/);
    const appModule = FILES.find((f) => f.name === 'app.module.ts')!;
    expect(appModule.text).not.toMatch(importsCommandModule);
    expect(appModule.text).not.toMatch(/cache-flush/);
  });
});
