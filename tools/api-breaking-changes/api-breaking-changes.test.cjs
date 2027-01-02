'use strict';
// node --test tools/api-breaking-changes/api-breaking-changes.test.cjs
//
// 1. compare-openapi.cjs on small hand-written documents: every rule, in both directions, and no false positive on an
//    identical document or on a compatible change.
// 2. extract-openapi.cjs on a small generated base/head pair of NestJS trees (written to a temp folder), then the comparer on
//    the two extracts: the extractor reads paths, DTO fields and their optionality, return types, @HttpCode,
//    @MobileApplication and JwtAuthGuard the way the comparer needs. Needs `typescript`, @nestjs/common and
//    class-validator: from the repository's node_modules, or from API_BC_MODULES_ROOT (a folder holding node_modules).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { compare, summarize, annotations, escapeWorkflowData } = require('./compare-openapi.cjs');

const REPO = path.resolve(__dirname, '../..');
const MODULES_ROOT = process.env.API_BC_MODULES_ROOT ? path.resolve(process.env.API_BC_MODULES_ROOT) : REPO;

const doc = (paths, schemas = {}) => ({ openapi: '3.0.3', info: { title: 't', version: '0' }, paths, components: { schemas } });
const obj = (properties, required = [], extra = {}) => ({ type: 'object', properties, ...(required.length ? { required } : {}), ...extra });
const op = ({ body, response, status = '200', params, mobile, security = true, manager } = {}) => ({
  operationId: 'X.y',
  ...(security ? { security: [{ bearer: [] }] } : {}),
  ...(mobile ? { 'x-mobile-application': mobile } : {}),
  ...(manager ? { 'x-manager-application': true } : {}),
  ...(params ? { parameters: params } : {}),
  ...(body ? { requestBody: { required: true, content: { 'application/json': { schema: body } } } } : {}),
  responses: { [status]: { description: 'Success', ...(response ? { content: { 'application/json': { schema: response } } } : {}) } },
});
const codes = (findings, level) => findings.filter((f) => !level || f.level === level).map((f) => f.code).sort();

test('annotations escape %, CR and LF in author-controlled text, so a finding cannot start a workflow command of its own', () => {
  assert.equal(escapeWorkflowData('a%b\rc\nd'), 'a%25b%0Dc%0Ad');
  assert.equal(escapeWorkflowData('%0A'), '%250A', 'an already-escaped sequence is escaped again, not decoded');
  const evil = [
    { level: 'breaking', operation: 'GET /a\n::add-mask::x', apps: ['web'], message: 'field `x\r\n::error::forged` removed (100%)' },
    { level: 'breaking', operation: 'GET /b%0A::warning::y', apps: ['web'], message: 'plain' },
    { level: 'warning', operation: 'GET /c\n::error::z', apps: ['web'], message: 'not breaking: no annotation' },
  ];
  const lines = annotations(evil);
  assert.deepEqual(lines, [
    '::error title=API breaking change::GET /a%0A::add-mask::x: field `x%0D%0A::error::forged` removed (100%25)\n',
    '::error title=API breaking change::GET /b%250A::warning::y: plain\n',
  ]);
  for (const line of lines) assert.equal(line.split(/\r|\n/).filter(Boolean).length, 1, 'exactly one line per annotation');
  assert.match(annotations(evil, { accepted: true })[0], /^::warning title=API breaking change::GET \/a%0A/);
  const many = Array.from({ length: 12 }, (_, i) => ({ level: 'breaking', operation: `GET /${i}`, apps: ['web'], message: 'm' }));
  assert.equal(annotations(many).length, 10);
});

test('identical documents: no finding', () => {
  const d = doc({ '/a/{id}': { get: op({ response: obj({ id: { type: 'string' } }, ['id']), mobile: ['staff_app'] }) } });
  assert.deepEqual(compare(d, structuredClone(d)), []);
});

test('endpoint removed is breaking, endpoint added is info, a renamed path parameter is the same route', () => {
  const base = doc({ '/a': { get: op() }, '/b/{id}': { get: op() } });
  const head = doc({ '/c': { post: op({ status: '201' }) }, '/b/{bId}': { get: op() } });
  const f = compare(base, head);
  assert.deepEqual(codes(f, 'breaking'), ['endpoint-removed']);
  assert.deepEqual(codes(f, 'info'), ['endpoint-added', 'path-parameter-renamed']);
  assert.equal(f.find((x) => x.code === 'endpoint-removed').operation, 'GET /a');
});

test('mobile access: losing a @MobileApplication target, gaining @ManagerApplication, gaining authentication', () => {
  const base = doc({ '/a': { get: op({ mobile: ['staff_app', 'venue_manager_app'] }) }, '/login': { post: op({ security: false }) } });
  const head = doc({ '/a': { get: op({ mobile: ['staff_app'], manager: true }) }, '/login': { post: op() } });
  const f = compare(base, head);
  assert.deepEqual(codes(f, 'breaking'), ['authentication-added', 'manager-only-added', 'mobile-access-removed']);
  assert.match(f.find((x) => x.code === 'mobile-access-removed').message, /Venue manager app/);
  assert.deepEqual(f.find((x) => x.code === 'mobile-access-removed').apps, ['Staff app', 'Venue manager app']);
});

test('request body: removed field (forbidNonWhitelisted), new required field, optional -> required, type change, enum narrowed', () => {
  const base = doc({
    '/a': {
      post: op({
        body: obj({ name: { type: 'string' }, colour: { type: 'string' }, count: { type: 'integer' }, kind: { type: 'string', enum: ['a', 'b'] }, note: { type: 'string' } }, ['name'], { additionalProperties: false }),
      }),
    },
  });
  const head = doc({
    '/a': {
      post: op({
        body: obj({ name: { type: 'string' }, count: { type: 'string' }, kind: { type: 'string', enum: ['a'] }, note: { type: 'string' }, venueId: { type: 'string', format: 'uuid' } }, ['name', 'note', 'venueId'], { additionalProperties: false }),
      }),
    },
  });
  const f = compare(base, head);
  assert.deepEqual(codes(f, 'breaking'), ['request-enum-value-removed', 'request-field-added-required', 'request-field-now-required', 'request-field-removed', 'request-type-changed']);
  assert.match(f.find((x) => x.code === 'request-field-removed').message, /body\.colour.*400/);
});

test('request: compatible changes are not breaking (new optional field, enum widened, required -> optional, integer -> number)', () => {
  const base = doc({ '/a': { post: op({ body: obj({ n: { type: 'integer' }, k: { type: 'string', enum: ['a'] }, r: { type: 'string' } }, ['r'], { additionalProperties: false }) }) } });
  const head = doc({ '/a': { post: op({ body: obj({ n: { type: 'number' }, k: { type: 'string', enum: ['a', 'b'] }, r: { type: 'string' }, extra: { type: 'boolean' } }, [], { additionalProperties: false }) }) } });
  const f = compare(base, head);
  assert.deepEqual(codes(f, 'breaking'), []);
  assert.deepEqual(codes(f, 'info'), ['request-enum-value-added', 'request-field-added']);
});

test('query parameters: removed (400 under forbidNonWhitelisted), new required, optional -> required', () => {
  const q = (name, required = false, schema = { type: 'string' }) => ({ name, in: 'query', required, schema });
  const base = doc({ '/a': { get: op({ params: [q('page'), q('sort'), q('limit')] }) } });
  const head = doc({ '/a': { get: op({ params: [q('page', true), q('limit'), q('cursor', true), q('x')] }) } });
  const f = compare(base, head);
  assert.deepEqual(codes(f, 'breaking'), ['request-parameter-added-required', 'request-parameter-now-required', 'request-parameter-removed']);
  assert.deepEqual(codes(f, 'info'), ['request-parameter-added']);
});

test('response: removed field, type change, may be missing, may be null, enum value added, array -> object, body gone', () => {
  const base = doc(
    {
      '/a': { get: op({ mobile: ['staff_app'], response: { $ref: '#/components/schemas/View' } }) },
      '/list': { get: op({ response: { type: 'array', items: { $ref: '#/components/schemas/View' } } }) },
      '/gone': { get: op({ response: obj({ x: { type: 'string' } }) }) },
    },
    { View: obj({ id: { type: 'string' }, pence: { type: 'number' }, note: { type: 'string' }, at: { type: 'string', format: 'date-time' }, status: { type: 'string', enum: ['open'] }, venue: { type: 'string' } }, ['id', 'pence', 'at', 'venue']) },
  );
  const head = doc(
    {
      '/a': { get: op({ mobile: ['staff_app'], response: { $ref: '#/components/schemas/View' } }) },
      '/list': { get: op({ response: obj({ items: { type: 'array' } }) }) },
      '/gone': { get: op() },
    },
    { View: obj({ id: { type: 'string' }, pence: { type: 'string' }, at: { type: 'string', format: 'date-time', nullable: true }, status: { type: 'string', enum: ['open', 'archived'] }, venue: { type: 'string' }, added: { type: 'string' } }, ['id', 'pence', 'at']) },
  );
  const f = compare(base, head);
  const a = f.filter((x) => x.operation === 'GET /a');
  assert.deepEqual(codes(a, 'breaking'), ['response-field-now-optional', 'response-field-removed', 'response-may-be-null', 'response-type-changed']);
  assert.deepEqual(codes(a, 'warning'), ['response-enum-value-added']);
  assert.deepEqual(codes(a, 'info'), ['response-field-added']);
  assert.deepEqual(codes(f.filter((x) => x.operation === 'GET /list'), 'breaking'), ['response-type-changed']);
  assert.deepEqual(codes(f.filter((x) => x.operation === 'GET /gone'), 'breaking'), ['response-body-removed']);
});

test('an unconstrained schema {} on either side is never reported; a status change is a warning', () => {
  const base = doc({ '/a': { post: op({ status: '201', response: {}, body: obj({ x: {} }, [], { additionalProperties: false }) }) } });
  const head = doc({ '/a': { post: op({ status: '200', response: obj({ y: { type: 'string' } }), body: obj({ x: { type: 'string' } }, [], { additionalProperties: false }) }) } });
  const f = compare(base, head);
  assert.deepEqual(codes(f), ['success-status-changed']);
  assert.equal(f[0].level, 'warning');
});

test('unions: variants are paired by component or type and compared; added / removed variants are listed', () => {
  const schemas = { Page: obj({ items: { type: 'array' }, next: { type: 'string' } }, ['items', 'next']) };
  const headSchemas = { Page: obj({ items: { type: 'array' } }, ['items']) };
  const base = doc({ '/a': { get: op({ response: { oneOf: [{ $ref: '#/components/schemas/Page' }, { type: 'array', items: { type: 'string' } }] } }) }, '/b': { post: op({ body: { oneOf: [{ type: 'string' }, { type: 'number' }] } }) } }, schemas);
  const head = doc({ '/a': { get: op({ response: { oneOf: [{ $ref: '#/components/schemas/Page' }, { type: 'boolean' }] } }) }, '/b': { post: op({ body: { type: 'string' } }) } }, headSchemas);
  const f = compare(base, head);
  assert.deepEqual(codes(f.filter((x) => x.operation === 'GET /a')), ['response-field-removed', 'response-variant-added', 'response-variant-removed']);
  assert.match(f.find((x) => x.code === 'response-field-removed').message, /response<Page>\.next/);
  assert.deepEqual(codes(f.filter((x) => x.operation === 'POST /b')), ['request-variant-removed']);
});

test('a handler that starts writing its own response (@Res()) is a warning, not a removed body', () => {
  const base = doc({ '/a': { get: op({ response: obj({ x: { type: 'string' } }) }) } });
  const head = structuredClone(base);
  head.paths['/a'].get.responses['200'].content = { '*/*': { schema: {} } };
  assert.deepEqual(codes(compare(base, head)), ['response-no-longer-checked']);
  assert.deepEqual(codes(compare(head, base)), []);
});

test('recursive components terminate', () => {
  const schemas = { Node: obj({ id: { type: 'string' }, parent: { $ref: '#/components/schemas/Node' }, kids: { type: 'array', items: { $ref: '#/components/schemas/Node' } } }, ['id']) };
  const headSchemas = structuredClone(schemas);
  headSchemas.Node.properties.id = { type: 'integer' };
  const f = compare(doc({ '/n': { get: op({ response: { $ref: '#/components/schemas/Node' } }) } }, schemas), doc({ '/n': { get: op({ response: { $ref: '#/components/schemas/Node' } }) } }, headSchemas));
  assert.deepEqual(codes(f), ['response-type-changed']);
});

test('summary: counts, callers column, the [breaking-change] acceptance line', () => {
  const f = compare(doc({ '/a': { get: op({ mobile: ['staff_app'] }) } }), doc({}));
  const md = summarize(f, { baseOps: 1, headOps: 0 });
  assert.match(md, /\*\*1 breaking change\*\*, 1 on endpoints the Android\/iPhone apps/);
  assert.match(md, /\| `GET \/a` \| Staff app \| endpoint removed/);
  assert.match(summarize(f, { accepted: true }), /Accepted: the pull request title carries \[breaking-change\]/);
  assert.match(summarize([], {}), /No breaking API change found/);
});

test('CLI: exit 1 on a breaking change, 0 with --accept-breaking, 2 on an unreadable document', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'api-bc-cli-'));
  const b = path.join(dir, 'b.json');
  const h = path.join(dir, 'h.json');
  fs.writeFileSync(b, JSON.stringify(doc({ '/a': { get: op() } })));
  fs.writeFileSync(h, JSON.stringify(doc({})));
  const run = (...extra) => spawnSync(process.execPath, [path.join(__dirname, 'compare-openapi.cjs'), '--base', b, '--head', h, ...extra], { encoding: 'utf8' });
  const r1 = run('--json', path.join(dir, 'f.json'), '--summary', path.join(dir, 's.md'));
  assert.equal(r1.status, 1, r1.stderr);
  assert.match(r1.stdout, /::error title=API breaking change::GET \/a: endpoint removed/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'f.json'), 'utf8'))[0].code, 'endpoint-removed');
  assert.equal(run('--accept-breaking').status, 0);
  fs.writeFileSync(h, '{"not":"openapi"}');
  assert.equal(run().status, 2);
});

// ---- the extractor on generated NestJS trees ---------------------------------------------------------------------------

const SHARED_BASE = `export type ThingStatus = 'open' | 'closed';\n`;
const SHARED_HEAD = `export type ThingStatus = 'open' | 'closed' | 'archived';\n`;
const GUARDS = `
export class JwtAuthGuard {}
export const MobileApplication = (..._t: string[]) => (() => undefined) as any;
export const ManagerApplication = () => (() => undefined) as any;
`;
const controller = (head) => `
import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post, Query, UseGuards } from '@nestjs/common';
import { IsInt, IsOptional, IsString, IsUUID } from 'class-validator';
import { ThingStatus } from '@rab/shared';
import { JwtAuthGuard, MobileApplication } from './guards';

export class CreateThingDto {
  @IsString() name!: string;
  ${head ? '@IsUUID() venueId!: string;' : '@IsOptional() @IsString() colour?: string;'}
  @IsInt() count!: number;
}
export class ListDto {
  ${head ? '' : '@IsOptional() '}@IsInt() page${head ? '!' : '?'}: number;
  @IsOptional() @IsString() sort?: string;
}
export interface ThingView {
  id: string;
  name: string;
  startsAt: Date;
  status: ThingStatus;
  pence: ${head ? 'string' : 'number'};
  ${head ? '' : 'note?: string;'}
  venue: { id: string; name: string } | null;
}
class ThingService {
  view(): ThingView { return null as any; }
  private secret = 1;
}

@Controller('rest/v1/things')
@UseGuards(JwtAuthGuard)
export class ThingController {
  private readonly svc = new ThingService();

  @MobileApplication('staff_app')
  @Get('me')
  async mine(): Promise<ThingView> { return this.svc.view(); }

  @Post()
  create(@Body() dto: CreateThingDto) { return { id: 'x', count: dto.count }; }

  @MobileApplication(${head ? "'staff_app'" : ''})
  @Get(':id')
  one(@Param('id', ParseUUIDPipe) id: string) { return [this.svc.view()]; }

  @Get()
  list(@Query() dto: ListDto) { return { items: [] as ThingView[], page: dto.page ?? 1 }; }
  ${
    head
      ? `@Post(':id/archive')
  @HttpCode(HttpStatus.OK)
  archive(@Param('id') id: string) { return { ok: true as const }; }`
      : `@Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  async remove(@Param('id') id: string): Promise<void> {}`
  }
}

@Controller('rest/v1/auth')
export class AuthController {
  @Post('login')
  @HttpCode(200)
  login(@Body() dto: CreateThingDto) { return { accessToken: 'x' }; }
}
`;

function writeTree(dir, head) {
  const src = path.join(dir, 'packages/rab-server/src/things');
  fs.mkdirSync(src, { recursive: true });
  fs.mkdirSync(path.join(dir, 'packages/rab-shared/src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'packages/rab-shared/src/index.ts'), head ? SHARED_HEAD : SHARED_BASE);
  fs.writeFileSync(path.join(src, 'guards.ts'), GUARDS);
  fs.writeFileSync(path.join(src, 'thing.controller.ts'), controller(head));
  // A spec file with a controller must be ignored.
  fs.writeFileSync(path.join(src, 'thing.controller.spec.ts'), "import { Controller, Get } from '@nestjs/common';\n@Controller('spec') export class S { @Get() x() { return 1; } }\n");
}

const haveModules = ['typescript', '@nestjs/common', 'class-validator'].every((m) => fs.existsSync(path.join(MODULES_ROOT, 'node_modules', m, 'package.json')));

test('extractor on generated trees, then the comparer on the two extracts', { skip: !haveModules && `no node_modules under ${MODULES_ROOT} (set API_BC_MODULES_ROOT)` }, () => {
  const ts = require(require.resolve('typescript', { paths: [MODULES_ROOT] }));
  const { extract } = require('./extract-openapi.cjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'api-bc-tree-'));
  writeTree(path.join(dir, 'base'), false);
  writeTree(path.join(dir, 'head'), true);
  const base = extract(ts, path.join(dir, 'base'), MODULES_ROOT);
  const head = extract(ts, path.join(dir, 'head'), MODULES_ROOT);

  // The base document itself.
  assert.deepEqual(Object.keys(base.paths), ['/rest/v1/auth/login', '/rest/v1/things', '/rest/v1/things/me', '/rest/v1/things/{id}']);
  const mine = base.paths['/rest/v1/things/me'].get;
  assert.deepEqual(mine['x-mobile-application'], ['staff_app']);
  assert.deepEqual(mine.security, [{ bearer: [] }]);
  const view = base.components.schemas.ThingView;
  assert.deepEqual(view.required, ['id', 'name', 'pence', 'startsAt', 'status', 'venue']);
  assert.deepEqual(view.properties.startsAt, { type: 'string', format: 'date-time' });
  assert.deepEqual(view.properties.status, { type: 'string', enum: ['closed', 'open'] });
  assert.equal(view.properties.venue.nullable, true);
  assert.equal(base.components.schemas.ThingService, undefined, 'a service is never a response schema');
  const create = base.paths['/rest/v1/things'].post;
  assert.deepEqual(Object.keys(create.responses), ['201']);
  const body = create.requestBody.content['application/json'].schema;
  assert.deepEqual(body.required, ['count', 'name']);
  assert.equal(body.additionalProperties, false);
  assert.deepEqual(body.properties.count, { type: 'integer' });
  const one = base.paths['/rest/v1/things/{id}'];
  assert.deepEqual(one.get['x-mobile-application'], ['staff_app', 'venue_manager_app'], 'no argument = both mobile apps');
  assert.deepEqual(one.get.parameters, [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }]);
  assert.deepEqual(Object.keys(one.delete.responses), ['204']);
  assert.equal(one.delete.responses['204'].content, undefined);
  const list = base.paths['/rest/v1/things'].get;
  assert.deepEqual(list.parameters.map((p) => [p.name, p.required]), [['page', false], ['sort', false]]);
  const login = base.paths['/rest/v1/auth/login'].post;
  assert.equal(login.security, undefined, 'no JwtAuthGuard = public');
  assert.deepEqual(Object.keys(login.responses), ['200']);

  // What changed between the two trees.
  const f = compare(base, head);
  const at = (operation, code) => f.find((x) => x.operation === operation && x.code === code);
  assert.ok(at('DELETE /rest/v1/things/{id}', 'endpoint-removed'));
  assert.ok(at('POST /rest/v1/things/{id}/archive', 'endpoint-added'));
  assert.ok(at('GET /rest/v1/things/{id}', 'mobile-access-removed'));
  assert.match(at('POST /rest/v1/things', 'request-field-removed').message, /body\.colour/);
  assert.match(at('POST /rest/v1/things', 'request-field-added-required').message, /body\.venueId/);
  assert.ok(at('GET /rest/v1/things', 'request-parameter-now-required'));
  assert.match(at('GET /rest/v1/things/me', 'response-field-removed').message, /response\.note/);
  assert.match(at('GET /rest/v1/things/me', 'response-type-changed').message, /response\.pence/);
  assert.match(at('GET /rest/v1/things/me', 'response-enum-value-added').message, /"archived"/);
  assert.ok(at('POST /rest/v1/auth/login', 'request-field-removed'), 'the shared DTO change reaches every route that uses it');
  assert.equal(f.filter((x) => x.operation === 'POST /rest/v1/auth/login' && x.code === 'authentication-added').length, 0);
  // Extracting the same tree twice gives the same document (no ordering noise).
  assert.deepEqual(extract(ts, path.join(dir, 'head'), MODULES_ROOT), head);
});
