import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * BUG-042 (#583 review I-3): keeps the class closed. In the manager, venue-manager and staff services, every method that
 * locks a target user's row (`lockLiveUser`) is acting on that person's account, so it must also refuse a platform-admin
 * target for a tenant-side actor: it calls `assertPlatformAdminTargetAllowed` itself, AFTER the lock and BEFORE its first
 * write, or it calls one of the named guarded helpers below (which are themselves checked). A new method that locks a
 * target and skips the guard fails here, not in a security review.
 *
 * A source scan, like the other *-cli-only / route-scan specs: it reads the three files as text and splits them into
 * methods at the two-space class-member indentation the files use.
 */
const SRC = join(__dirname, '..', '..', '..');
const SERVICES = [
  'modules/manager/services/manager.service.ts',
  'modules/manager/services/venue-manager.service.ts',
  'modules/staff/services/staff.service.ts',
] as const;

/** Private helpers that lock and guard the target themselves; a method may call one of these instead of the guard. */
const GUARDED_HELPERS = ['findPendingProfileOrFail', 'setEmploymentStatus'] as const;

/**
 * Intended exceptions: `<file>#<method>` -> why the method may lock a target without the guard. Empty today. An entry
 * needs a comment naming the owner decision or review that allows it.
 */
const ALLOW_LIST: Record<string, string> = {};

const GUARD = 'assertPlatformAdminTargetAllowed(';
const LOCK = 'lockLiveUser(';
/** Calls that change data; the guard must come before the first of them. */
const WRITES = /\b(?:manager\.(?:update|save|insert|delete|remove|softDelete|upsert)|this\.fileService\.store|this\.auditService\.record|this\.securityVersion\.bumpUser|this\.refreshTokenService\.revokeAllForUser)\(/;

interface Method {
  name: string;
  body: string;
}

function splitMethods(source: string): Method[] {
  const header = /^ {2}(?:(?:private|public|protected|static|readonly)\s+)*(?:async\s+)?([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\(/gm;
  const starts: Array<{ name: string; index: number }> = [];
  for (let m = header.exec(source); m; m = header.exec(source)) {
    if (['if', 'for', 'while', 'switch', 'catch', 'return', 'constructor'].includes(m[1]!)) continue;
    starts.push({ name: m[1]!, index: m.index });
  }
  return starts.map((s, i) => ({ name: s.name, body: source.slice(s.index, starts[i + 1]?.index ?? source.length) }));
}

/** Returns a reason string when `method` breaks the rule, or null when it is fine. */
function violation(method: Method): string | null {
  const lockAt = method.body.indexOf(LOCK);
  if (lockAt < 0) return null;
  const guardAt = method.body.indexOf(GUARD, lockAt);
  if (guardAt >= 0) {
    const write = WRITES.exec(method.body.slice(lockAt, guardAt));
    return write ? `writes (${write[0]}) between lockLiveUser and the guard` : null;
  }
  if (GUARDED_HELPERS.some((h) => method.body.includes(`this.${h}(`))) return null;
  return 'locks a target user (lockLiveUser) but never calls assertPlatformAdminTargetAllowed or a guarded helper';
}

describe('BUG-042: every target-locking method in the manager, venue-manager and staff services refuses a platform-admin target', () => {
  const parsed = SERVICES.map((file) => ({ file, source: readFileSync(join(SRC, file), 'utf8') }));

  it.each(SERVICES)('%s: each method that calls lockLiveUser also calls the guard after the lock and before any write', (file) => {
    const { source } = parsed.find((p) => p.file === file)!;
    const methods = splitMethods(source);
    const locking = methods.filter((m) => m.body.includes(LOCK));
    expect(locking.length).toBeGreaterThan(0); // not vacuous
    // Every lockLiveUser call in the file sits inside a parsed method (the splitter missed none).
    expect(locking.reduce((n, m) => n + m.body.split(LOCK).length - 1, 0)).toBe(source.split(LOCK).length - 1);
    const failures = locking
      .filter((m) => !(`${file}#${m.name}` in ALLOW_LIST))
      .map((m) => ({ method: m.name, problem: violation(m) }))
      .filter((f) => f.problem);
    expect(failures).toEqual([]);
  });

  it('lockLiveUser is imported under its own name only (no alias that would hide a call from the scan)', () => {
    for (const { file, source } of parsed) {
      expect({ file, aliased: /\blockLiveUser\s+as\s+\w+/.test(source) }).toEqual({ file, aliased: false });
      expect({ file, guardAliased: /\bassertPlatformAdminTargetAllowed\s+as\s+\w+/.test(source) }).toEqual({ file, guardAliased: false });
    }
  });

  it('each named guarded helper exists and itself locks and guards', () => {
    const all = parsed.flatMap(({ source }) => splitMethods(source));
    for (const helper of GUARDED_HELPERS) {
      const found = all.filter((m) => m.name === helper);
      expect({ helper, found: found.length > 0 }).toEqual({ helper, found: true });
      for (const m of found) {
        expect({ helper, locks: m.body.includes(LOCK), guards: m.body.includes(GUARD) }).toEqual({ helper, locks: true, guards: true });
        expect({ helper, problem: violation(m) }).toEqual({ helper, problem: null });
      }
    }
  });

  it('the allow-list names only methods that exist and really lock a target', () => {
    for (const key of Object.keys(ALLOW_LIST)) {
      const [file, name] = key.split('#') as [string, string];
      const entry = parsed.find((p) => p.file === file);
      expect({ key, file: !!entry }).toEqual({ key, file: true });
      const method = splitMethods(entry!.source).find((m) => m.name === name);
      expect({ key, locks: !!method?.body.includes(LOCK) }).toEqual({ key, locks: true });
      expect(ALLOW_LIST[key]!.trim().length).toBeGreaterThan(0);
    }
  });

  describe('negative controls: the checker itself', () => {
    const wrap = (body: string) => `class X {\n  async target(ctx: Ctx, id: string) {\n${body}\n  }\n\n  async other() {\n    return 1;\n  }\n}\n`;

    it('flags a method that locks without the guard', () => {
      const [m] = splitMethods(wrap(`    await lockLiveUser(manager, profile.userId, 'x');\n    await manager.update(User, profile.userId, { firstName: 'y' });`));
      expect(m!.name).toBe('target');
      expect(violation(m!)).toMatch(/never calls/);
    });

    it('flags a guard that comes after a write', () => {
      const [m] = splitMethods(
        wrap(`    await lockLiveUser(manager, profile.userId, 'x');\n    await manager.update(User, profile.userId, { a: 1 });\n    await assertPlatformAdminTargetAllowed(manager, ctx.userId, profile.userId, 'x');`),
      );
      expect(violation(m!)).toMatch(/writes \(manager\.update\(\)/);
    });

    it('flags a guard that comes only before the lock', () => {
      const [m] = splitMethods(wrap(`    await assertPlatformAdminTargetAllowed(manager, ctx.userId, id, 'x');\n    await lockLiveUser(manager, profile.userId, 'x');`));
      expect(violation(m!)).toMatch(/never calls/);
    });

    it('accepts the guard right after the lock, and a guarded helper', () => {
      const [ok] = splitMethods(wrap(`    await lockLiveUser(manager, profile.userId, 'x');\n    await assertPlatformAdminTargetAllowed(manager, ctx.userId, profile.userId, 'x');\n    await manager.update(User, profile.userId, {});`));
      expect(violation(ok!)).toBeNull();
      const [viaHelper] = splitMethods(wrap(`    await lockLiveUser(manager, profile.userId, 'x');\n    return this.setEmploymentStatus(ctx, id, 'inactive');`));
      expect(violation(viaHelper!)).toBeNull();
    });

    it('ignores a method that never locks a target', () => {
      const methods = splitMethods(wrap(`    return manager.update(User, id, {});`));
      expect(methods.map((m) => violation(m))).toEqual([null, null]);
    });
  });
});
