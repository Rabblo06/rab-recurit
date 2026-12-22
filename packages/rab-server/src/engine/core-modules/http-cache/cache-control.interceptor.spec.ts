import 'reflect-metadata';
import { CanActivate, Controller, ExecutionContext, Get, Header, Injectable, INestApplication, NotFoundException, Res, UnauthorizedException, UseGuards } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import type { Response } from 'express';
import request from 'supertest';

import { cacheControlFor, NO_STORE, NO_STORE_ROUTE_PREFIXES, PRIVATE_NO_CACHE } from './cache-control-policy';
import { CacheControlInterceptor } from './cache-control.interceptor';
import { applyGlobalValidationPipe } from '../../utils/global-validation-pipe';

/** Owner WB3: the default Cache-Control of every API answer (no database: a small app with the real interceptor). */
describe('cacheControlFor (WB3 policy)', () => {
  it.each([
    ['/rest/v1/payroll/period?month=2026-12', true],
    ['/rest/v1/payroll/runs/00000000-0000-4000-8000-000000000001/export', true],
    ['/rest/v1/payroll/me/payslips', true],
    ['/rest/v1/payroll/me/statements', true],
    ['/rest/v1/payroll/adjustments', true],
    ['/rest/v1/reports/exports', true],
    ['/rest/v1/attendance/me/history', true],
    ['/rest/v1/attendance/report/shift/00000000-0000-4000-8000-000000000001', true],
    ['/rest/v1/staff', true],
    ['/rest/v1/staff/00000000-0000-4000-8000-000000000001', true],
    ['/rest/v1/staff/00000000-0000-4000-8000-000000000001/role-rates', true],
    ['/rest/v1/staff-documents/me', true],
    ['/rest/v1/me/time-off', true],
    ['/rest/v1/profile', true],
    ['/rest/v1/auth/me', true],
    ['/rest/v1/auth/login', false],
    ['/rest/v1/auth/refresh', false],
  ])('%s → no-store (payroll or personal data; authenticated %s)', (path, authenticated) => {
    expect(cacheControlFor(path, authenticated)).toBe(NO_STORE);
  });

  it.each(['/rest/v1/shifts', '/rest/v1/venues', '/rest/v1/offers', '/rest/v1/dashboard/summary', '/rest/v1/notifications', '/rest/v1/admin/health/report', '/rest/v1/staffing'])(
    '%s → private, no-cache when authenticated, nothing when not (the Worker then adds no-store)',
    (path) => {
      expect(cacheControlFor(path, true)).toBe(PRIVATE_NO_CACHE);
      expect(cacheControlFor(path, false)).toBeNull();
    },
  );

  it('a prefix covers the path below it, never a longer sibling name', () => {
    expect(cacheControlFor('/rest/v1/staffing', true)).toBe(PRIVATE_NO_CACHE);
    expect(cacheControlFor('/rest/v1/profiles-public', true)).toBe(PRIVATE_NO_CACHE);
    expect(cacheControlFor('/rest/v1/staff/', true)).toBe(NO_STORE);
  });

  it('answers outside the API (health, readiness, static) get nothing', () => {
    for (const path of ['/healthz', '/readyz', '/', '/rest/v2/payroll', '/rest/v1x/payroll']) expect(cacheControlFor(path, true)).toBeNull();
  });

  it('every no-store prefix says why', () => {
    for (const { prefix, why } of NO_STORE_ROUTE_PREFIXES) expect({ prefix, why: why.length > 10 }).toEqual({ prefix, why: true });
  });
});

@Injectable()
class FakeAuthGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<{ headers: Record<string, string>; authContext?: unknown }>();
    if (req.headers.authorization !== 'Bearer ok') throw new UnauthorizedException();
    req.authContext = { userId: 'u1' };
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

  @Get('public/workspace-host')
  host() {
    return { state: 'none' };
  }
}

describe('CacheControlInterceptor (WB3)', () => {
  let app: INestApplication;
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [FakeApiController],
      providers: [{ provide: APP_INTERCEPTOR, useClass: CacheControlInterceptor }],
    }).compile();
    app = applyGlobalValidationPipe(moduleRef.createNestApplication({ logger: false }));
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
  });

  it('authenticated JSON → private, no-cache; payroll → no-store (an error answer too)', async () => {
    expect((await http().get('/rest/v1/venues').set('Authorization', 'Bearer ok')).headers['cache-control']).toBe(PRIVATE_NO_CACHE);
    expect((await http().get('/rest/v1/payroll/period').set('Authorization', 'Bearer ok')).headers['cache-control']).toBe(NO_STORE);
    const missing = await http().get('/rest/v1/staff/missing').set('Authorization', 'Bearer ok');
    expect({ status: missing.status, cacheControl: missing.headers['cache-control'] }).toEqual({ status: 404, cacheControl: NO_STORE });
  });

  it('a handler that sets its own Cache-Control keeps it (ETag replies, file previews)', async () => {
    const unread = await http().get('/rest/v1/notifications/unread-count').set('Authorization', 'Bearer ok');
    expect({ etag: unread.headers.etag, cacheControl: unread.headers['cache-control'] }).toEqual({ etag: '"t1"', cacheControl: PRIVATE_NO_CACHE });
    expect((await http().get('/rest/v1/files/preview').set('Authorization', 'Bearer ok')).headers['cache-control']).toBe('private, max-age=3600');
  });

  it('an unauthenticated answer and a refused request get none here (owner L4: the Worker adds no-store)', async () => {
    expect((await http().get('/rest/v1/public/workspace-host')).headers['cache-control']).toBeUndefined();
    const refused = await http().get('/rest/v1/payroll/period');
    expect({ status: refused.status, cacheControl: refused.headers['cache-control'] }).toEqual({ status: 401, cacheControl: undefined });
  });
});
