import type { ExecutionContext, Type } from '@nestjs/common';
import { readdirSync, readFileSync, statSync } from 'fs';
import { join, relative } from 'path';

import { AuthController } from '../auth/controllers/auth.controller';
import { GoogleAuthController } from '../auth/controllers/google-auth.controller';
import { ReadinessController } from '../health/readiness.controller';
import { FilesController } from '../storage/files.controller';
import { PublicWorkspaceHostController } from '../workspace-host/public-workspace-host.controller';
import { routeCountsPerAddressOnly } from './throttle-tracker';

/**
 * #572 review M-1: the venue Wi-Fi tracker (per address + verified user) must never apply to a credential route or a
 * public probe, or a person could attach their own valid Bearer token to sign-in attempts and get one more credential
 * budget per account they hold. These tests read the REAL controllers' metadata, then scan every controller so a new
 * unauthenticated throttled route cannot forget the marker.
 */
function contextFor(cls: Type<unknown>, handler: string): Pick<ExecutionContext, 'getHandler' | 'getClass'> {
  const fn = (cls.prototype as Record<string, unknown>)[handler];
  if (typeof fn !== 'function') throw new Error(`${handler} is not a handler of ${cls.name}`);
  return { getHandler: () => fn as () => void, getClass: (() => cls) as ExecutionContext['getClass'] };
}

describe('per-address-only routes on the real controllers', () => {
  it.each([
    [AuthController, 'login'],
    [AuthController, 'refresh'],
    [AuthController, 'verifyMfaChallenge'],
    [AuthController, 'forgotPassword'],
    [AuthController, 'resetPassword'],
    [AuthController, 'activateAccount'],
    [AuthController, 'setPassword'],
    [GoogleAuthController, 'callback'],
    [PublicWorkspaceHostController, 'resolve'],
    // #572 review L1: public, unauthenticated, no @Throttle of their own (the global 120/min applies).
    [AuthController, 'config'],
    [ReadinessController, 'check'],
  ] as const)('%p.%s counts per address only', (cls, handler) => {
    expect(routeCountsPerAddressOnly(contextFor(cls, handler))).toBe(true);
  });

  it('an ordinary signed-in route (file previews) may count per address + user', () => {
    expect(routeCountsPerAddressOnly(contextFor(FilesController, 'previews'))).toBe(false);
  });
});

const SRC_ROOT = join(__dirname, '..', '..', '..');

function controllerFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      if (name !== 'node_modules' && name !== '__tests__') out.push(...controllerFiles(path));
    } else if (name.endsWith('.controller.ts') && !name.endsWith('.spec.ts')) {
      out.push(path);
    }
  }
  return out;
}

/** Each controller class in a file: the decorators written right above `export class`, and the class body. */
function controllerClasses(source: string): Array<{ classDecorators: string; body: string }> {
  const parts = source.split(/^export class /m);
  const classes: Array<{ classDecorators: string; body: string }> = [];
  for (let i = 1; i < parts.length; i += 1) {
    const before = parts[i - 1]!.split('\n');
    const decorators: string[] = [];
    for (let j = before.length - 1; j >= 0; j -= 1) {
      const line = before[j]!.trim();
      if (line === '' || line.startsWith('//') || line.startsWith('/*') || line.startsWith('*')) continue;
      // Single-line class decorators only (as every controller writes them). A multi-line one would end the walk early
      // and hide a class-level guard, which makes this test fail loudly, never pass silently.
      if (!line.startsWith('@')) break;
      decorators.unshift(line);
    }
    classes.push({ classDecorators: decorators.join('\n'), body: parts[i]! });
  }
  return classes;
}

/** The decorator block of every handler in a class body that carries @Throttle. */
function throttledHandlerBlocks(body: string): string[] {
  const lines = body.split('\n');
  const blocks: string[] = [];
  let block: string[] = [];
  for (const line of lines) {
    const comment = /^\s*(\/\/|\/\*|\*)/.test(line);
    if (/^  @/.test(line) || (block.length > 0 && (/^    /.test(line) || comment))) {
      block.push(line);
      continue;
    }
    if (block.length > 0 && block.some((l) => /^\s*@Throttle\(/.test(l))) blocks.push(`${block.join('\n')}\n${line}`);
    block = [];
  }
  return blocks;
}

/** The decorator block of every route handler (any HTTP method decorator) in a class body. */
function routeHandlerBlocks(body: string): string[] {
  const lines = body.split('\n');
  const blocks: string[] = [];
  let block: string[] = [];
  for (const line of lines) {
    const comment = /^\s*(\/\/|\/\*|\*)/.test(line);
    if (/^  @/.test(line) || (block.length > 0 && (/^    /.test(line) || comment))) {
      block.push(line);
      continue;
    }
    if (block.length > 0 && block.some((l) => /^\s*@(Get|Post|Put|Patch|Delete|All|Head|Options|Sse)\(/.test(l))) blocks.push(`${block.join('\n')}\n${line}`);
    block = [];
  }
  return blocks;
}

describe('every unauthenticated throttled route counts per address only', () => {
  it('has @RateLimitRequired() or @ThrottlePerAddress() unless JwtAuthGuard guards it', () => {
    const missing: string[] = [];
    for (const file of controllerFiles(SRC_ROOT)) {
      for (const { classDecorators, body } of controllerClasses(readFileSync(file, 'utf8'))) {
        const classAuthenticated = /@UseGuards\([^)]*\bJwtAuthGuard\b/.test(classDecorators);
        const classPerAddress = /@RateLimitRequired\(\)|@ThrottlePerAddress\(\)/.test(classDecorators);
        if (classAuthenticated || classPerAddress) continue;
        for (const block of throttledHandlerBlocks(body)) {
          if (/@UseGuards\([^)]*\bJwtAuthGuard\b/.test(block)) continue;
          if (/@RateLimitRequired\(\)|@ThrottlePerAddress\(\)/.test(block)) continue;
          missing.push(`${relative(SRC_ROOT, file)}: ${block.trim().split('\n').pop()!.trim()}`);
        }
      }
    }
    expect(missing).toEqual([]);
  });

  it('#572 review L1: every unauthenticated route, with or without its own @Throttle, is per address or skips the throttle', () => {
    // The global 120/min applies to routes without @Throttle too, so a public route without a marker would accept the
    // per address + user counter for a caller who attaches their own valid token.
    const missing: string[] = [];
    for (const file of controllerFiles(SRC_ROOT)) {
      for (const { classDecorators, body } of controllerClasses(readFileSync(file, 'utf8'))) {
        if (/@UseGuards\([^)]*\bJwtAuthGuard\b/.test(classDecorators)) continue;
        if (/@RateLimitRequired\(\)|@ThrottlePerAddress\(\)|@SkipThrottle\(/.test(classDecorators)) continue;
        for (const block of routeHandlerBlocks(body)) {
          if (/@UseGuards\([^)]*\bJwtAuthGuard\b/.test(block)) continue;
          if (/@RateLimitRequired\(\)|@ThrottlePerAddress\(\)|@SkipThrottle\(/.test(block)) continue;
          missing.push(`${relative(SRC_ROOT, file)}: ${block.trim().split('\n').pop()!.trim()}`);
        }
      }
    }
    expect(missing).toEqual([]);
  });

  it('the wider scan is not vacuous: it sees the public config and readiness routes', () => {
    const auth = readFileSync(join(SRC_ROOT, 'engine/core-modules/auth/controllers/auth.controller.ts'), 'utf8');
    expect(routeHandlerBlocks(controllerClasses(auth)[0]!.body).some((b) => /async config\(/.test(b))).toBe(true);
    const ready = readFileSync(join(SRC_ROOT, 'engine/core-modules/health/readiness.controller.ts'), 'utf8');
    expect(routeHandlerBlocks(controllerClasses(ready)[0]!.body)).toHaveLength(1);
  });

  it('the scan is not vacuous: it finds the known unauthenticated throttled routes', () => {
    const auth = readFileSync(join(SRC_ROOT, 'engine/core-modules/auth/controllers/auth.controller.ts'), 'utf8');
    const [authClass] = controllerClasses(auth);
    expect(authClass).toBeDefined();
    expect(/@UseGuards\([^)]*\bJwtAuthGuard\b/.test(authClass!.classDecorators)).toBe(false);
    expect(throttledHandlerBlocks(authClass!.body).length).toBeGreaterThanOrEqual(8);
    const host = readFileSync(join(SRC_ROOT, 'engine/core-modules/workspace-host/public-workspace-host.controller.ts'), 'utf8');
    expect(throttledHandlerBlocks(controllerClasses(host)[0]!.body)).toHaveLength(1);
  });
});
