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

import { enforceNoStore, NO_STORE } from './cache-control-policy';
import { NoStoreMiddleware, noStoreMiddleware } from './no-store.middleware';
import { AllExceptionsFilter } from '../../filters/all-exceptions.filter';
import { ExceptionHandlerService } from '../exception-handler/exception-handler.service';
import { applyGlobalValidationPipe } from '../../utils/global-validation-pipe';

/**
 * Owner H24 (23 Dec 2026): every API response is `Cache-Control: no-store`, every response that sets a cookie, every
 * error. No database: a small app with the real middleware and the real AllExceptionsFilter.
 */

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

  // The notifications' ETag replies used to say `private, no-cache`: a handler's own value is replaced, the ETag kept.
  @Get('notifications/unread-count')
  @UseGuards(FakeAuthGuard)
  unread(@Res() res: Response) {
    res.setHeader('ETag', '"t1"');
    res.setHeader('Cache-Control', 'private, no-cache');
    res.json({ count: 0 });
  }

  @Get('files/preview')
  @UseGuards(FakeAuthGuard)
  @Header('Cache-Control', 'private, max-age=3600')
  preview() {
    return { ok: true };
  }

  // A value handed straight to writeHead (object and Node's flat-array form) is corrected too.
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

  @Get('raw/nested')
  rawNested(@Res() res: Response) {
    res.writeHead(200, [['Content-Type', 'text/plain'], ['Cache-Control', 'public, max-age=86400']] as unknown as string[]);
    res.end('x');
  }

  @Post('auth/login')
  login(@Res({ passthrough: true }) res: Response) {
    res.cookie('rab_session', 'opaque', { httpOnly: true, sameSite: 'lax' });
    res.setHeader('Cache-Control', 'public, max-age=600');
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
    consumer.apply(NoStoreMiddleware).forRoutes('*');
  }
}

// Two bootstraps: AppModule's middleware alone (what every integration test runs) and main.ts's extra `app.use` ahead of
// Nest's body parsers (production). Only the second can cover a body the parser refuses before any module middleware.
describe.each([
  { setup: 'AppModule middleware only', mainUse: false },
  { setup: 'main.ts app.use + AppModule middleware', mainUse: true },
])('NoStoreMiddleware, $setup (owner H24: every API response is no-store)', ({ mainUse }) => {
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
    const nest = moduleRef.createNestApplication({ logger: false });
    if (mainUse) nest.use(noStoreMiddleware);
    app = applyGlobalValidationPipe(nest);
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
  });

  it.each(['/rest/v1/venues', '/rest/v1/payroll/period', '/rest/v1/public/workspace-host', '/healthz'])('every route class: %s → no-store', async (path) => {
    const res = await authed(path);
    expect({ path, status: res.status, cacheControl: res.headers['cache-control'] }).toEqual({ path, status: 200, cacheControl: NO_STORE });
  });

  it('error answers are no-store: a guard 401, a handler 404, an unknown route 404 (in and outside /rest/v1), the exception filter 500', async () => {
    const results = await Promise.all([
      http().get('/rest/v1/payroll/period'),
      authed('/rest/v1/staff/missing'),
      authed('/rest/v1/does-not-exist'),
      http().get('/not-an-api-path'),
      http().get('/rest/v1/boom'),
    ]);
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

  it('a response that sets a cookie is no-store, even when the handler asked for a public cache', async () => {
    const res = await http().post('/rest/v1/auth/login').send({});
    expect(res.headers['set-cookie']?.length).toBeGreaterThan(0);
    expect(res.headers['cache-control']).toBe(NO_STORE);
  });

  it('a handler, an @Header() or a header object given to writeHead cannot escape: the value written is no-store', async () => {
    const unread = await authed('/rest/v1/notifications/unread-count');
    expect({ etag: unread.headers.etag, cacheControl: unread.headers['cache-control'] }).toEqual({ etag: '"t1"', cacheControl: NO_STORE });
    expect((await authed('/rest/v1/files/preview')).headers['cache-control']).toBe(NO_STORE);
    expect((await http().get('/rest/v1/raw/object')).headers['cache-control']).toBe(NO_STORE);
    expect((await http().get('/rest/v1/raw/array')).headers['cache-control']).toBe(NO_STORE);
    expect((await http().get('/rest/v1/raw/nested')).headers['cache-control']).toBe(NO_STORE);
  });

  it('a HEAD and an OPTIONS answer are no-store', async () => {
    expect((await http().head('/rest/v1/public/workspace-host')).headers['cache-control']).toBe(NO_STORE);
    expect((await http().options('/rest/v1/venues')).headers['cache-control']).toBe(NO_STORE);
  });
});

describe('enforceNoStore', () => {
  it('is idempotent (main.ts and AppModule both install it): writeHead is wrapped once', () => {
    const calls: unknown[][] = [];
    const headers = new Map<string, unknown>();
    const res = {
      headersSent: false,
      setHeader: (name: string, value: unknown) => headers.set(name.toLowerCase(), value),
      writeHead: (...args: unknown[]): void => {
        calls.push(args);
      },
    };
    enforceNoStore(res as never);
    const wrapped = res.writeHead;
    enforceNoStore(res as never);
    noStoreMiddleware({} as never, res as never, () => undefined);
    expect(res.writeHead).toBe(wrapped);
    headers.set('cache-control', 'private, no-cache');
    res.writeHead(200);
    expect({ calls: calls.length, cacheControl: headers.get('cache-control') }).toEqual({ calls: 1, cacheControl: NO_STORE });
  });
});

/**
 * Static check: no source file under rab-server/src may set a Cache-Control other than no-store. The middleware replaces
 * it anyway; this keeps the code from claiming a policy it does not get, and fails on a new route that tries.
 */
describe('static check: no Cache-Control other than no-store in rab-server sources', () => {
  const root = join(__dirname, '..', '..', '..');

  function sources(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) return name === '__tests__' || name === 'node_modules' ? [] : sources(full);
      return /\.ts$/.test(name) && !/\.spec\.ts$/.test(name) ? [full] : [];
    });
  }

  it('every Cache-Control a source file sets is no-store', () => {
    // setHeader('Cache-Control', X) / header('Cache-Control', X) / set('Cache-Control', X) / @Header('Cache-Control', X)
    const setter = /(?:setHeader|header|set|Header)\(\s*['"`]cache-control['"`]\s*,\s*([^)]*)\)/gi;
    const offenders: string[] = [];
    let seen = 0;
    for (const file of sources(root)) {
      const text = readFileSync(file, 'utf8');
      for (const match of text.matchAll(setter)) {
        seen++;
        const value = match[1]!.trim();
        if (value !== "'no-store'" && value !== '"no-store"' && value !== 'NO_STORE') offenders.push(`${relative(root, file)}: ${match[0]}`);
      }
    }
    expect(seen).toBeGreaterThan(0);
    expect(offenders).toEqual([]);
  });
});
