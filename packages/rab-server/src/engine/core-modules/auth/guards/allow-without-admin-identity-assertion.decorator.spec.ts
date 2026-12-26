import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

import { AuthController } from '../controllers/auth.controller';
import { ALLOW_WITHOUT_ADMIN_IDENTITY_ASSERTION } from './allow-without-admin-identity-assertion.decorator';

/**
 * #509 review M1: skipping the platform-admin identity-proxy check is allowed on exactly ONE route, `POST /auth/logout`.
 * A second use anywhere in rab-server (a controller, a class-level decorator, a re-export) fails here.
 */
const SERVER_SRC = join(__dirname, '../../../..');

function productionSources(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === '__tests__' || name.startsWith('.')) continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...productionSources(full));
    else if (name.endsWith('.ts') && !name.endsWith('.spec.ts')) out.push(full);
  }
  return out;
}

describe('@AllowWithoutAdminIdentityAssertion (PR 7, #509 review M1)', () => {
  it('is applied to AuthController.logout', () => {
    expect(Reflect.getMetadata(ALLOW_WITHOUT_ADMIN_IDENTITY_ASSERTION, AuthController.prototype.logout)).toBe(true);
    expect(Reflect.getMetadata(ALLOW_WITHOUT_ADMIN_IDENTITY_ASSERTION, AuthController)).toBeUndefined();
  });

  it('is referenced nowhere else: every use of the identifiers or the metadata key, outside comments and its own file', () => {
    // Counts every reference (not lines), so an alias, a re-export, applyDecorators(...), a class-level use or a second use
    // on the same line all fail. Comments are dropped first (block comments, and line comments that start a line).
    const REFERENCE = /\bAllowWithoutAdminIdentityAssertion\b|\bALLOW_WITHOUT_ADMIN_IDENTITY_ASSERTION\b|rab\.allowWithoutAdminIdentityAssertion/g;
    const references: Record<string, string[]> = {};
    for (const file of productionSources(SERVER_SRC)) {
      if (file.endsWith('allow-without-admin-identity-assertion.decorator.ts')) continue;
      const code = readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
      const lines = code.split('\n').filter((line) => (line.match(REFERENCE)?.length ?? 0) > 0);
      if (lines.length === 0) continue;
      references[relative(SERVER_SRC, file).split(sep).join('/')] = lines.flatMap((line) => (line.match(REFERENCE) ?? []).map(() => line.trim()));
    }
    expect(Object.keys(references).sort()).toEqual(['engine/core-modules/auth/controllers/auth.controller.ts', 'engine/core-modules/auth/guards/jwt-auth.guard.ts']);

    const controller = references['engine/core-modules/auth/controllers/auth.controller.ts']!;
    expect(controller).toHaveLength(2);
    expect(controller[0]).toMatch(/^import \{ AllowWithoutAdminIdentityAssertion \} from '..\/guards\/allow-without-admin-identity-assertion.decorator';$/);
    expect(controller[1]).toBe('@AllowWithoutAdminIdentityAssertion()');

    const guard = references['engine/core-modules/auth/guards/jwt-auth.guard.ts']!;
    expect(guard).toHaveLength(2);
    expect(guard[0]).toMatch(/^import \{ ALLOW_WITHOUT_ADMIN_IDENTITY_ASSERTION \} from '.\/allow-without-admin-identity-assertion.decorator';$/);
    expect(guard[1]).toContain('this.reflector.getAllAndOverride<boolean>(ALLOW_WITHOUT_ADMIN_IDENTITY_ASSERTION, [context.getHandler(), context.getClass()])');

    // The one decorator line sits on the logout handler.
    const source = readFileSync(join(SERVER_SRC, 'engine/core-modules/auth/controllers/auth.controller.ts'), 'utf8').split('\n');
    const at = source.findIndex((line) => line.trim() === '@AllowWithoutAdminIdentityAssertion()');
    expect(source.slice(at - 4, at).join('\n')).toContain("@Post('logout')");
    expect(source.slice(at + 1, at + 4).join('\n')).toContain('async logout(');
  });
});
