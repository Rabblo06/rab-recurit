/**
 * H119 (owner decision 27 Dec, option a): the break-glass two-factor reset "works only from the server's shell (not over
 * HTTP)". Proven statically over every production source file of rab-server and rab-worker (specs, tests and builds
 * excluded), the same way as cache-flush-cli-only.spec.ts:
 *  1. the command (its module path, its class, its run function) is referenced only by the CLI's own module graph;
 *  2. nothing outside src/command imports the CommandModule, the CLI entry or this command, so AppModule (the HTTP
 *     application) and the Worker can never load it;
 *  3. no controller or resolver (an HTTP / GraphQL route) references it, and no route path names a break-glass reset;
 *  4. it is an ops command: owner login only, operator label required (ops-run.ts OPS_COMMANDS).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

import { OPS_COMMANDS } from './ops/ops-run';
import { MFA_BREAK_GLASS_COMMAND } from './mfa-break-glass-reset.command';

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

const BREAK_GLASS_REFERENCE = /mfa-break-glass-reset(\.command)?['"]|\b(MfaBreakGlassResetCommand|runMfaBreakGlassReset)\b|mfa:break-glass-reset/;

describe('mfa:break-glass-reset is server-shell only (H119)', () => {
  it('scans a realistic number of production files (the walk itself works)', () => {
    expect(FILES.length).toBeGreaterThan(500);
    expect(FILES.some((f) => f.name === 'command/mfa-break-glass-reset.command.ts')).toBe(true);
  });

  it('only the CLI module graph (the command, the CommandModule, the ops command list, the shared CLI notice copy) references it', () => {
    const allowed = new Set([
      'command/mfa-break-glass-reset.command.ts',
      'command/command.module.ts',
      'command/ops/ops-run.ts',
      // Comment only: the shared pre-auth lookup names its two callers.
      'command/cli-user-lookup.ts',
      // Comments only: where the notice kind and the exported services say who uses them.
      'engine/core-modules/email/templates.ts',
      'engine/core-modules/auth/auth.module.ts',
    ]);
    const referencing = FILES.filter((f) => BREAK_GLASS_REFERENCE.test(f.text)).map((f) => f.name);
    expect(referencing).toEqual(expect.arrayContaining(['command/mfa-break-glass-reset.command.ts', 'command/command.module.ts']));
    expect(referencing.filter((name) => !allowed.has(name))).toEqual([]);
  });

  it('nothing outside src/command imports the CommandModule, the CLI entry or the break-glass command', () => {
    const offenders = FILES.filter((f) => !f.name.startsWith('command/'))
      .filter((f) => /(?:from\s+|require\(\s*|import\(\s*)['"][^'"]*command\/(?:command\.module|mfa-break-glass-reset\.command|main|index)['"]/.test(f.text))
      .map((f) => f.name);
    expect(offenders).toEqual([]);
  });

  it('no controller or resolver references it, and no route path names a break-glass or reset of two-factor', () => {
    const routes = FILES.filter((f) => /\.(controller|resolver)\.ts$/.test(f.name) || /@(Controller|Resolver)\(/.test(f.text));
    expect(routes.length).toBeGreaterThan(10);
    expect(routes.filter((f) => BREAK_GLASS_REFERENCE.test(f.text)).map((f) => f.name)).toEqual([]);
    const routePath = /@(?:Get|Post|Put|Patch|Delete|All)\(\s*['"`]([^'"`]*)['"`]/g;
    const named = routes.flatMap((f) => [...f.text.matchAll(routePath)].map((m) => `${f.name}: ${m[1]}`)).filter((p) => /break[-_]?glass/i.test(p));
    expect(named).toEqual([]);
  });

  it('the CommandModule is bootstrapped only by command/main.ts with CommandFactory, and is not part of AppModule', () => {
    const importsCommandModule = /import\s*(?:type\s*)?\{[^}]*\bCommandModule\b[^}]*\}\s*from/;
    expect(FILES.filter((f) => importsCommandModule.test(f.text) && !f.name.startsWith('command/')).map((f) => f.name)).toEqual([]);
    const main = FILES.find((f) => f.name === 'command/main.ts')!;
    expect(main.text).toMatch(/CommandFactory/);
    expect(main.text).not.toMatch(/NestFactory/);
    const appModule = FILES.find((f) => f.name === 'app.module.ts')!;
    expect(appModule.text).not.toMatch(importsCommandModule);
    expect(appModule.text).not.toMatch(/break-glass/);
  });

  it('is an ops command: owner login only, operator label required', () => {
    expect(OPS_COMMANDS).toContain(MFA_BREAK_GLASS_COMMAND);
  });
});
