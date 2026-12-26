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

  it('is applied nowhere else: one use in all of rab-server/src, on the line before logout’s guard', () => {
    const uses: string[] = [];
    for (const file of productionSources(SERVER_SRC)) {
      const lines = readFileSync(file, 'utf8').split('\n');
      lines.forEach((line, index) => {
        if (/^\s*@AllowWithoutAdminIdentityAssertion\s*\(\s*\)/.test(line)) uses.push(`${relative(SERVER_SRC, file).split(sep).join('/')}:${index + 1}`);
      });
      // Any other way of setting the same metadata (SetMetadata with the key or its string) counts as a use too.
      lines.forEach((line, index) => {
        if (/SetMetadata\(\s*(ALLOW_WITHOUT_ADMIN_IDENTITY_ASSERTION|'rab\.allowWithoutAdminIdentityAssertion')/.test(line) && !file.endsWith('allow-without-admin-identity-assertion.decorator.ts')) {
          uses.push(`${relative(SERVER_SRC, file).split(sep).join('/')}:${index + 1} (SetMetadata)`);
        }
      });
    }
    expect(uses).toHaveLength(1);
    expect(uses[0]).toMatch(/^engine\/core-modules\/auth\/controllers\/auth\.controller\.ts:\d+$/);

    const controller = readFileSync(join(SERVER_SRC, 'engine/core-modules/auth/controllers/auth.controller.ts'), 'utf8').split('\n');
    const at = Number(uses[0]!.split(':')[1]) - 1;
    const next = controller.slice(at + 1, at + 4).join('\n');
    expect(controller.slice(at - 4, at).join('\n')).toContain("@Post('logout')");
    expect(next).toContain('async logout(');
  });
});
