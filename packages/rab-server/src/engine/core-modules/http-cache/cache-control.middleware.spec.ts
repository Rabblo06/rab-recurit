import 'reflect-metadata';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import {
  CanActivate,
  Controller,
  ExecutionContext,
  Get,
  Header,
  Injectable,
  INestApplication,
  MiddlewareConsumer,
  Module,
  NestModule,
  NotFoundException,
  Post,
  Res,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import type { Response } from 'express';
import request from 'supertest';

import { enforceCacheControl, finalCacheControl, NO_STORE, NO_STORE_ROUTES, PRIVATE_NO_CACHE, routeCacheControl } from './cache-control-policy';
import { CacheControlMiddleware, cacheControlMiddleware } from './cache-control.middleware';
import { AllExceptionsFilter } from '../../filters/all-exceptions.filter';
import { ExceptionHandlerService } from '../exception-handler/exception-handler.service';
import { applyGlobalValidationPipe } from '../../utils/global-validation-pipe';

/**
 * Owner H24 (corrected 23 Dec 2026 11:05): `no-store` for sign-in / sign-out / refresh / MFA / password reset, account,
 * security and admin settings, payroll, timesheets, attendance, invoices, staff personal details, every response that
 * sets a cookie and every error; `private, no-cache` plus an ETag (an unchanged answer is a 304) for everything else.
 * No database: a small app with the real middleware and the real AllExceptionsFilter.
 */
const ID = '00000000-0000-4000-8000-000000000001';

describe('routeCacheControl / finalCacheControl (H24 policy)', () => {
  it.each([
    '/rest/v1/auth/login',
    '/rest/v1/auth/logout',
    '/rest/v1/auth/refresh',
    '/rest/v1/auth/me',
    '/rest/v1/auth/mfa',
    '/rest/v1/auth/mfa/challenge/verify',
    '/rest/v1/auth/step-up',
    '/rest/v1/auth/forgot-password',
    '/rest/v1/auth/reset-password',
    '/rest/v1/auth/set-password',
    '/rest/v1/auth/google/start',
    '/rest/v1/auth/login-handoff/redeem',
    '/rest/v1/invitations/accept',
    '/rest/v1/member-invitations',
    '/rest/v1/profile',
    '/rest/v1/profile/sessions',
    '/rest/v1/email-change/confirm',
    '/rest/v1/push/devices',
    '/rest/v1/workspace/security',
    '/rest/v1/admin/security',
    `/rest/v1/admin/organisations/${ID}/settings/security`,
    `/rest/v1/admin/users/${ID}/sessions/revoke`,
    '/rest/v1/payroll/period?month=2026-12',
    '/rest/v1/payroll/me/payslips',
    '/rest/v1/payroll/settings/holiday-pay',
    '/rest/v1/reports/exports',
    '/rest/v1/attendance/me/history',
    `/rest/v1/timeline/attendance/${ID}`,
    '/rest/v1/staff',
    `/rest/v1/staff/${ID}/role-rates`,
    `/rest/v1/staff/${ID}/reset-password`,
    `/rest/v1/timeline/staff/${ID}`,
    '/rest/v1/staff-documents/me',
    `/rest/v1/files/${ID}`,
    '/rest/v1/time-off',
    '/rest/v1/me/time-off',
    `/rest/v1/managers/${ID}/reset-password`,
    `/rest/v1/venue-managers/${ID}/reset-password`,
    '/rest/v1/org-admin/venue-managers',
    '/rest/v1/members',
    '/rest/v1/workspace',
    '/rest/v1/roles',
    '/rest/v1/ai/settings/model-policy',
    '/rest/v1/audit-logs',
    `/rest/v1/timeline/payroll-records/${ID}`,
    `/rest/v1/venues/${ID}/role-rates`,
    // Express matches routes case-insensitively, so the class is decided on the lower-cased path.
    '/rest/v1/Payroll/period',
    '/rest/v1/AUTH/me',
    `/rest/v1/Staff/${ID}`,
  ])('%s → no-store', (path) => {
    expect(routeCacheControl(path)).toBe(NO_STORE);
    expect(finalCacheControl({ url: path, status: 200, setsCookie: false, handlerValue: PRIVATE_NO_CACHE })).toBe(NO_STORE);
  });

  it.each([
    '/rest/v1/shifts',
    '/rest/v1/shifts/requests?limit=50',
    '/rest/v1/offers',
    '/rest/v1/offers/mine',
    '/rest/v1/notifications',
    '/rest/v1/notifications/unread-count',
    '/rest/v1/dashboard/summary',
    '/rest/v1/venues',
    '/rest/v1/search?q=a',
    '/rest/v1/realtime/stream',
    `/rest/v1/timeline/shifts/${ID}`,
    '/rest/v1/public/workspace-host',
    '/rest/v1/staffing',
    '/rest/v1/workspaces-public',
    '/rest/v1/administration',
    `/rest/v1/venues/${ID}`,
    '/rest/v1/ai/conversations',
  ])('polled and other data %s → private, no-cache', (path) => {
    expect(routeCacheControl(path)).toBe(PRIVATE_NO_CACHE);
  });

  it('anything outside the API root is no-store', () => {
    for (const path of ['/healthz', '/readyz', '/probe', '/', '/rest/v2/shifts', '/rest/v1x/shifts']) expect(routeCacheControl(path)).toBe(NO_STORE);
  });

  it('errors, cookies and a handler asking for no-store make any route no-store; nothing looser than private, no-cache leaves', () => {
    const url = '/rest/v1/shifts';
    for (const status of [400, 401, 403, 404, 409, 429, 500, 503]) expect(finalCacheControl({ url, status, setsCookie: false, handlerValue: null })).toBe(NO_STORE);
    expect(finalCacheControl({ url, status: 200, setsCookie: true, handlerValue: PRIVATE_NO_CACHE })).toBe(NO_STORE);
    expect(finalCacheControl({ url, status: 304, setsCookie: true, handlerValue: null })).toBe(NO_STORE);
    expect(finalCacheControl({ url, status: 200, setsCookie: false, handlerValue: 'no-store' })).toBe(NO_STORE);
    for (const looser of ['public, max-age=31536000, immutable', 'private, max-age=3600', 'no-cache', 'max-age=0', 'private, no-cache, max-age=60']) {
      expect(finalCacheControl({ url, status: 200, setsCookie: false, handlerValue: looser })).toBe(PRIVATE_NO_CACHE);
    }
    // The event stream's own stricter variant is kept (no-transform keeps a proxy from buffering it).
    expect(finalCacheControl({ url: '/rest/v1/realtime/stream', status: 200, setsCookie: false, handlerValue: 'private, no-cache, no-transform' })).toBe('private, no-cache, no-transform');
    expect(finalCacheControl({ url, status: 304, setsCookie: false, handlerValue: null })).toBe(PRIVATE_NO_CACHE);
  });

  it('a prefix covers the path below it, never a longer sibling name; every prefix says why', () => {
    expect(routeCacheControl('/rest/v1/staff/')).toBe(NO_STORE);
    expect(routeCacheControl('/rest/v1/staffing')).toBe(PRIVATE_NO_CACHE);
    expect(routeCacheControl('/rest/v1/payrolls')).toBe(PRIVATE_NO_CACHE);
    for (const { prefix, why } of NO_STORE_ROUTES) expect({ prefix, why: why.length > 10 }).toEqual({ prefix, why: true });
  });
});

@Injectable()
class FakeAuthGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<{ headers: Record<string, string> }>();
    if (req.headers.authorization !== 'Bearer ok') throw new UnauthorizedException();
    return true;
  }
}

@Controller('rest/v1')
class FakeApiController {
  @Get('venues')
  @UseGuards(FakeAuthGuard)
  venues() {
    return [{ id: 'v1' }];
  }

  @Get('payroll/period')
  @UseGuards(FakeAuthGuard)
  payroll() {
    return { rows: [] };
  }

  @Get('staff/missing')
  @UseGuards(FakeAuthGuard)
  missing() {
    throw new NotFoundException();
  }

  @Get('boom')
  boom() {
    throw new Error('unexpected');
  }

  // The notifications' ETag replies (#439): their own `private, no-cache` and tag, 304 when unchanged.
  @Get('notifications/unread-count')
  @UseGuards(FakeAuthGuard)
  unread(@Res() res: Response) {
    res.setHeader('ETag', '"t1"');
    res.setHeader('Cache-Control', PRIVATE_NO_CACHE);
    if (res.req.headers['if-none-match'] === '"t1"') {
      res.status(304).end();
      return;
    }
    res.json({ count: 0 });
  }

  @Get('shifts/preview')
  @UseGuards(FakeAuthGuard)
  @Header('Cache-Control', 'public, max-age=3600')
  preview() {
    return { ok: true };
  }

  // A value handed straight to writeHead (object and Node's flat array) is corrected too.
  @Get('raw/object')
  rawObject(@Res() res: Response) {
    res.writeHead(200, { 'Content-Type': 'text/plain', 'cache-control': 'public, max-age=86400' });
    res.end('x');
  }

  @Get('raw/array')
  rawArray(@Res() res: Response) {
    res.writeHead(200, ['Content-Type', 'text/plain', 'Cache-Control', 'public, max-age=86400']);
    res.end('x');
  }

  // A cookie on a route that is otherwise private, no-cache, set through the header argument of writeHead.
  @Get('raw/cookie')
  rawCookie(@Res() res: Response) {
    res.writeHead(200, { 'Content-Type': 'text/plain', 'Set-Cookie': 'a=b; HttpOnly' });
    res.end('x');
  }

  // A cookie on a route that is otherwise private, no-cache (a session touch on a polled read).
  @Get('dashboard/summary')
  summary(@Res({ passthrough: true }) res: Response) {
    res.cookie('rab_session', 'opaque', { httpOnly: true, sameSite: 'lax' });
    res.setHeader('Cache-Control', PRIVATE_NO_CACHE);
    return { ok: true };
  }

  @Post('auth/login')
  login(@Res({ passthrough: true }) res: Response) {
    res.cookie('rab_session', 'opaque', { httpOnly: true, sameSite: 'lax' });
    return { ok: true };
  }

  @Get('public/workspace-host')
  host() {
    return { state: 'none' };
  }
}

@Controller()
class FakeOutsideApiController {
  @Get('healthz')
  health() {
    return { ok: true };
  }
}

@Module({ controllers: [FakeApiController, FakeOutsideApiController] })
class FakeAppModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(CacheControlMiddleware).forRoutes('*');
  }
}

// Two bootstraps: AppModule's middleware alone (what every integration test runs) and main.ts's extra `app.use` ahead of
// Nest's body parsers (production). Only the second can cover a body the parser refuses before any module middleware.
describe.each([
  { setup: 'AppModule middleware only', mainUse: false },
  { setup: 'main.ts app.use + AppModule middleware', mainUse: true },
])('CacheControlMiddleware, $setup (owner H24)', ({ mainUse }) => {
  let app: INestApplication;
  const http = () => request(app.getHttpServer());
  const authed = (path: string) => http().get(path).set('Authorization', 'Bearer ok');

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [FakeAppModule],
      providers: [
        { provide: ExceptionHandlerService, useValue: { captureExceptions: jest.fn() } },
        { provide: APP_FILTER, useClass: AllExceptionsFilter },
      ],
    }).compile();
    app = applyGlobalValidationPipe(moduleRef.createNestApplication({ logger: false }));
    // Before init(), so ahead of the body parsers Nest registers there (as main.ts does before listen()).
    if (mainUse) app.use(cacheControlMiddleware);
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
  });

  it('polled data → private, no-cache with an ETag, and an unchanged answer is a 304 (Express tag and the #439 tag)', async () => {
    const first = await authed('/rest/v1/venues');
    expect({ status: first.status, cacheControl: first.headers['cache-control'], etag: typeof first.headers.etag }).toEqual({ status: 200, cacheControl: PRIVATE_NO_CACHE, etag: 'string' });
    const again = await authed('/rest/v1/venues').set('If-None-Match', first.headers.etag);
    expect({ status: again.status, cacheControl: again.headers['cache-control'] }).toEqual({ status: 304, cacheControl: PRIVATE_NO_CACHE });
    const unread = await authed('/rest/v1/notifications/unread-count');
    expect({ etag: unread.headers.etag, cacheControl: unread.headers['cache-control'] }).toEqual({ etag: '"t1"', cacheControl: PRIVATE_NO_CACHE });
    const unchanged = await authed('/rest/v1/notifications/unread-count').set('If-None-Match', '"t1"');
    expect({ status: unchanged.status, cacheControl: unchanged.headers['cache-control'] }).toEqual({ status: 304, cacheControl: PRIVATE_NO_CACHE });
  });

  it('no-store routes and paths outside the API → no-store', async () => {
    for (const path of ['/rest/v1/payroll/period', '/healthz']) {
      const res = await authed(path);
      expect({ path, status: res.status, cacheControl: res.headers['cache-control'] }).toEqual({ path, status: 200, cacheControl: NO_STORE });
    }
  });

  it('error answers are no-store: a guard 401, a handler 404, an unknown route 404 (in and outside /rest/v1), the exception filter 500', async () => {
    // One after another: parallel supertest calls on a server that is not listening race its ephemeral listen.
    const results: { status: number; headers: Record<string, string> }[] = [];
    for (const send of [
      () => http().get('/rest/v1/venues'),
      () => authed('/rest/v1/staff/missing'),
      () => authed('/rest/v1/does-not-exist'),
      () => http().get('/not-an-api-path'),
      () => http().get('/rest/v1/boom'),
    ]) results.push(await send());
    expect(results.map((r) => ({ status: r.status, cacheControl: r.headers['cache-control'] }))).toEqual([
      { status: 401, cacheControl: NO_STORE },
      { status: 404, cacheControl: NO_STORE },
      { status: 404, cacheControl: NO_STORE },
      { status: 404, cacheControl: NO_STORE },
      { status: 500, cacheControl: NO_STORE },
    ]);
  });

  it(mainUse ? 'a body the JSON parser refuses (400, before any module middleware) is no-store' : 'a body the JSON parser refuses is a 400', async () => {
    const res = await http().post('/rest/v1/auth/login').set('Content-Type', 'application/json').send('{"broken');
    expect(res.status).toBe(400);
    // Only main.ts's app.use runs ahead of the parsers; production always has it (main.ts).
    if (mainUse) expect(res.headers['cache-control']).toBe(NO_STORE);
  });

  it('a response that sets a cookie is never private, no-cache: it is no-store, even on a polled route', async () => {
    for (const res of [await http().post('/rest/v1/auth/login').send({}), await http().get('/rest/v1/dashboard/summary'), await http().get('/rest/v1/raw/cookie')]) {
      expect(res.headers['set-cookie']?.length).toBeGreaterThan(0);
      expect(res.headers['cache-control']).toBe(NO_STORE);
    }
  });

  it('a looser value from a handler, an @Header() or a header object given to writeHead is replaced by private, no-cache', async () => {
    expect((await authed('/rest/v1/shifts/preview')).headers['cache-control']).toBe(PRIVATE_NO_CACHE);
    for (const path of ['/rest/v1/raw/object', '/rest/v1/raw/array']) expect((await http().get(path)).headers['cache-control']).toBe(PRIVATE_NO_CACHE);
  });

  it('a HEAD and an OPTIONS answer follow the route class', async () => {
    expect((await http().head('/rest/v1/public/workspace-host')).headers['cache-control']).toBe(PRIVATE_NO_CACHE);
    expect((await http().options('/rest/v1/payroll/period')).headers['cache-control']).toBe(NO_STORE);
  });
});

describe('enforceCacheControl', () => {
  it('is idempotent (main.ts and AppModule both install it): writeHead is wrapped once', () => {
    const calls: unknown[][] = [];
    const headers = new Map<string, unknown>();
    const res = {
      headersSent: false,
      setHeader: (name: string, value: unknown) => headers.set(name.toLowerCase(), value),
      getHeader: (name: string) => headers.get(name.toLowerCase()),
      hasHeader: (name: string) => headers.has(name.toLowerCase()),
      writeHead: (...args: unknown[]): void => {
        calls.push(args);
      },
    };
    const req = { url: '/rest/v1/shifts' };
    enforceCacheControl(req, res as never);
    const wrapped = res.writeHead;
    enforceCacheControl(req, res as never);
    cacheControlMiddleware(req as never, res as never, () => undefined);
    expect(res.writeHead).toBe(wrapped);
    headers.set('cache-control', 'public, max-age=60');
    res.writeHead(200);
    expect({ calls: calls.length, cacheControl: headers.get('cache-control') }).toEqual({ calls: 1, cacheControl: PRIVATE_NO_CACHE });
  });
});

/**
 * Static check: no source file under rab-server/src may set a Cache-Control other than the two H24 classes. The
 * middleware corrects it anyway; this keeps the code from claiming a policy it does not get, and fails on a new route
 * that tries.
 */
describe('static check: rab-server sources set only no-store or private, no-cache', () => {
  const root = join(__dirname, '..', '..', '..');

  function sources(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) return name === '__tests__' || name === 'node_modules' ? [] : sources(full);
      return /\.ts$/.test(name) && !/\.spec\.ts$/.test(name) ? [full] : [];
    });
  }

  it('every Cache-Control a source file sets is one of the two classes', () => {
    // setHeader('Cache-Control', X) / header('Cache-Control', X) / set('Cache-Control', X) / @Header('Cache-Control', X)
    const setter = /(?:setHeader|header|set|Header)\(\s*['"`]cache-control['"`]\s*,\s*([^)]*)\)/gi;
    const allowed = new Set(["'no-store'", '"no-store"', 'NO_STORE', "'private, no-cache'", '"private, no-cache"', 'PRIVATE_NO_CACHE']);
    const offenders: string[] = [];
    let seen = 0;
    for (const file of sources(root)) {
      if (file.endsWith(join('http-cache', 'cache-control-policy.ts'))) continue; // the enforcement itself writes the computed value
      const text = readFileSync(file, 'utf8');
      for (const match of text.matchAll(setter)) {
        seen++;
        if (!allowed.has(match[1]!.trim())) offenders.push(`${relative(root, file)}: ${match[0]}`);
      }
    }
    expect(seen).toBeGreaterThan(0);
    expect(offenders).toEqual([]);
  });
});
