/**
 * H119 (owner decision 27 Dec, option a): the break-glass two-factor reset "works only from the server's shell (not over
 * HTTP)". Proven statically over every production source file of rab-server and rab-worker (specs, tests and builds
 * excluded), the same way as cache-flush-cli-only.spec.ts:
 *  1. the command (its module path, its class, its run function) is referenced only by the CLI's own module graph;
 *  2. nothing outside src/command imports the CommandModule, the CLI entry or this command, so AppModule (the HTTP
 *     application) and the Worker can never load it;
 *  3. no controller or resolver (an HTTP / GraphQL route) references it, and no route path names a break-glass reset;
 *  4. it is an ops command: owner login only, operator label required (ops-run.ts OPS_COMMANDS);
 *  5. (#580 review L2) the two-factor primitives it uses stay private to AuthModule: MfaFactorService and
 *     MfaSecurityNoticeService are not exported, only engine/core-modules/auth and this command reference them, no file
 *     under modules/ imports them, `core.mfa_disable` is called only where it was before, and the `reset_by_server`
 *     notice is sent only by this command. So a new route, resolver or AI action cannot reproduce the reset with them.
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
      // Comment only: where the notice kind says who sends it.
      'engine/core-modules/email/templates.ts',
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

  describe('the two-factor primitives stay private to AuthModule (#580 review L2)', () => {
    const names = (re: RegExp) => FILES.filter((f) => re.test(f.text)).map((f) => f.name);
    const inAuth = (name: string) => name.startsWith('engine/core-modules/auth/');

    it('AuthModule does not export MfaFactorService or MfaSecurityNoticeService', () => {
      const authModule = FILES.find((f) => f.name === 'engine/core-modules/auth/auth.module.ts')!;
      const exportsBlock = /exports:\s*\[([\s\S]*?)\]/.exec(authModule.text);
      expect(exportsBlock).not.toBeNull();
      expect(exportsBlock![1]).not.toMatch(/\bMfaFactorService\b|\bMfaSecurityNoticeService\b/);
    });

    it('only engine/core-modules/auth and this command reference MfaFactorService or MfaSecurityNoticeService', () => {
      const referencing = names(/\bMfaFactorService\b|\bMfaSecurityNoticeService\b|mfa-factor\.service|mfa-security-notice\.service/);
      expect(referencing).toContain('command/mfa-break-glass-reset.command.ts');
      expect(referencing.filter((name) => !inAuth(name) && name !== 'command/mfa-break-glass-reset.command.ts')).toEqual([]);
    });

    it('no file under modules/ (the staffing domain) imports anything from engine/core-modules/auth/services/mfa-*', () => {
      expect(names(/from\s+['"][^'"]*core-modules\/auth\/(?:services\/mfa-|mfa\/)/).filter((name) => name.startsWith('modules/'))).toEqual([]);
    });

    it('mfa_disable (qualified, unqualified or quoted) appears only in AuthModule, user deletion, its own SQL and this command\'s docs', () => {
      const allowed = (name: string) =>
        inAuth(name) ||
        name.startsWith('database/') ||
        name === 'engine/core-modules/user-deletion/user-deletion.service.ts' ||
        name === 'command/mfa-break-glass-reset.command.ts';
      // #580 delta N1: any mention, not only `core.mfa_disable(`: catches `mfa_disable(`, `"mfa_disable"` and `core."mfa_disable"`.
      expect(names(/\bmfa_disable\b/).filter((name) => !allowed(name))).toEqual([]);
    });

    it("the 'reset_by_server' notice is sent only by this command (the template defines it)", () => {
      const referencing = names(/['"]reset_by_server['"]/);
      expect(referencing.filter((name) => !['command/mfa-break-glass-reset.command.ts', 'engine/core-modules/email/templates.ts', 'engine/core-modules/auth/services/mfa-security-notice.service.ts'].includes(name))).toEqual([]);
    });

    it('a lookup that bypasses module exports (ModuleRef `strict: false`) appears in no rab-server production file but this command', () => {
      // The Worker has its own module graph without AuthModule; the class-name allow-list above already covers its files.
      expect(names(/strict\s*:\s*false/).filter((name) => !name.startsWith('../'))).toEqual(['command/mfa-break-glass-reset.command.ts']);
    });

    it('nothing inside or outside auth re-exports or aliases the two services under another name (#580 delta N1)', () => {
      const SERVICE = '(?:MfaFactorService|MfaSecurityNoticeService)';
      const SERVICE_FILE = "['\"][^'\"]*(?:mfa-factor|mfa-security-notice)\\.service['\"]";
      const patterns: Array<[string, RegExp]> = [
        // export * from './services/mfa-factor.service'  /  export * as x from …
        ['star re-export', new RegExp(`export\\s*\\*(?:\\s*as\\s+\\w+)?\\s*from\\s*${SERVICE_FILE}`)],
        // export { MfaFactorService } / export { MfaFactorService as Factors } (with or without `from`)
        ['named re-export', new RegExp(`export\\s*(?:type\\s*)?\\{[^}]*\\b${SERVICE}\\b[^}]*\\}`)],
        // import { MfaFactorService as X }: a renamed import is the first step of every alias
        ['renamed import', new RegExp(`\\b${SERVICE}\\s+as\\s+\\w+`)],
        // const X = MfaFactorService / X: typeof MfaFactorService = …
        ['value alias', new RegExp(`(?:=|typeof)\\s*${SERVICE}\\b(?!\\s*[.(<])`)],
        // a provider under another token: { provide: X, useExisting / useClass: MfaFactorService } or a factory injecting it
        ['provider alias', new RegExp(`use(?:Existing|Class)\\s*:\\s*${SERVICE}\\b|inject\\s*:\\s*\\[[^\\]]*\\b${SERVICE}\\b`)],
      ];
      // Negative control: each pattern catches the form it is named after (the scan below is not vacuous).
      const samples: Record<string, string> = {
        'star re-export': "export * from './services/mfa-factor.service';",
        'named re-export': "export { MfaFactorService as Factors } from './services/mfa-factor.service';",
        'renamed import': "import { MfaSecurityNoticeService as Notices } from '../auth/services/mfa-security-notice.service';",
        'value alias': 'export const Factors = MfaFactorService;',
        'provider alias': "{ provide: 'FACTORS', useExisting: MfaFactorService }",
      };
      for (const [kind, re] of patterns) expect({ kind, caught: re.test(samples[kind]!) }).toEqual({ kind, caught: true });
      // The command's own lookup and the services' own definitions are not aliases.
      for (const [, re] of patterns) {
        expect(re.test('const factors = this.authPrivate(MfaFactorService);')).toBe(false);
        expect(re.test('export class MfaFactorService {')).toBe(false);
      }
      const offenders = FILES.flatMap((f) => patterns.filter(([, re]) => re.test(f.text)).map(([kind]) => `${f.name}: ${kind}`));
      expect(offenders).toEqual([]);
    });
  });
});
