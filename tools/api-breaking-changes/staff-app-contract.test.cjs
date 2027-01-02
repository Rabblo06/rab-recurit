'use strict';
// node --test tools/api-breaking-changes/staff-app-contract.test.cjs
//
// Self-test of staff-app-contract.cjs: a contract check that cannot fail proves nothing. Every rule is shown to fail on a
// small hand-written document or Dart tree, and to pass on a compatible one. The real check (the extract of this tree and
// the real Flutter source) runs in ci-breaking-changes.yaml and ci-server.yaml's `staff-app-contract` job.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const c = require('./staff-app-contract.cjs');

/** A document that honours the contract exactly: the contract's own schemas as the server's response types. */
function goodDoc() {
  const paths = {};
  for (const [key, contract] of Object.entries(c.CONTRACT_RESPONSES)) {
    const [method, route] = key.split(' ');
    const untyped = Boolean(c.UNTYPED_IN_DOCUMENT[key]);
    paths[route] = {
      [method.toLowerCase()]: {
        operationId: key,
        ...(contract.public ? {} : { security: [{ bearer: [] }], 'x-mobile-application': ['staff_app'] }),
        responses: {
          [contract.status]: { description: 'Success', content: untyped ? { '*/*': { schema: {} } } : { 'application/json': { schema: structuredClone(contract.schema) } } },
        },
      },
    };
  }
  return { openapi: '3.0.3', info: { title: 't', version: '0' }, paths, components: { schemas: structuredClone(c.CONTRACT_COMPONENTS) } };
}

const problemsOf = (doc) => c.staticProblems(doc).problems;
const op = (doc, key) => {
  const [method, route] = key.split(' ');
  return doc.paths[route][method.toLowerCase()];
};

test('a document built from the contract itself has no problem', () => {
  assert.deepEqual(problemsOf(goodDoc()), []);
});

test('the contract covers the endpoints #287 covered, and only the notification ones are untyped', () => {
  assert.deepEqual(Object.keys(c.CONTRACT_RESPONSES).sort(), [
    'GET /rest/v1/attendance/me/active',
    'GET /rest/v1/attendance/me/history',
    'GET /rest/v1/auth/me',
    'GET /rest/v1/notifications',
    'GET /rest/v1/notifications/unread-count',
    'GET /rest/v1/offers/mine',
    'GET /rest/v1/payroll/me/payslips',
    'POST /rest/v1/auth/login',
  ]);
  assert.deepEqual(Object.keys(c.UNTYPED_IN_DOCUMENT).sort(), ['GET /rest/v1/notifications', 'GET /rest/v1/notifications/unread-count']);
});

test('endpoint gone, status changed, sign-in behind a guard, Staff app token refused', () => {
  let doc = goodDoc();
  delete doc.paths['/rest/v1/auth/me'];
  assert.match(problemsOf(doc).join('\n'), /GET \/rest\/v1\/auth\/me: no such operation/);

  doc = goodDoc();
  const me = op(doc, 'GET /rest/v1/auth/me');
  me.responses = { 201: me.responses[200] };
  assert.match(problemsOf(doc).join('\n'), /auth\/me: success status is 201, the app expects 200/);

  doc = goodDoc();
  op(doc, 'POST /rest/v1/auth/login').security = [{ bearer: [] }];
  assert.match(problemsOf(doc).join('\n'), /auth\/login: now needs authentication/);

  doc = goodDoc();
  op(doc, 'GET /rest/v1/offers/mine')['x-mobile-application'] = ['venue_manager_app'];
  assert.match(problemsOf(doc).join('\n'), /offers\/mine: @MobileApplication does not name staff_app/);

  doc = goodDoc();
  delete op(doc, 'GET /rest/v1/payroll/me/payslips').security;
  assert.match(problemsOf(doc).join('\n'), /payslips: no JwtAuthGuard/);
});

test('untyped responses: a new one fails, and a listed one that becomes typed fails too', () => {
  let doc = goodDoc();
  op(doc, 'GET /rest/v1/auth/me').responses['200'].content = { '*/*': { schema: {} } };
  assert.match(problemsOf(doc).join('\n'), /auth\/me: the document does not type this response/);

  doc = goodDoc();
  op(doc, 'GET /rest/v1/notifications/unread-count').responses['200'].content = { 'application/json': { schema: { $ref: '#/components/schemas/ContractUnreadCount' } } };
  assert.match(problemsOf(doc).join('\n'), /unread-count: the document types this response now; remove it from UNTYPED_IN_DOCUMENT/);
});

test('response fields: required field missing or optional, null the app refuses, retyped, reformatted, unknown enum value', () => {
  const mutate = (fn) => {
    const doc = goodDoc();
    fn(doc.components.schemas);
    return problemsOf(doc).join('\n');
  };
  assert.match(mutate((s) => delete s.ContractCurrentUser.properties.email), /auth\/me\.email: required by the app, not in the server's response type/);
  assert.match(
    mutate((s) => (s.ContractCurrentUser.required = s.ContractCurrentUser.required.filter((x) => x !== 'roles'))),
    /auth\/me\.roles: required by the app, optional in the server's response type/,
  );
  assert.match(mutate((s) => (s.ContractOfferSummary.properties.venueName = { type: 'string', nullable: true })), /venueName: the server may send null/);
  assert.match(mutate((s) => (s.ContractOfferSummary.properties.payRatePence = { type: 'string' })), /payRatePence: the app reads integer, the server declares string/);
  assert.match(mutate((s) => (s.ContractPayslip.properties.payday = { type: 'string', format: 'date-time' })), /payday: the app parses format date, the server declares date-time/);
  assert.match(
    mutate((s) => (s.ContractPayslip.properties.status = { type: 'string', enum: ['upcoming', 'processing', 'available', 'paid', 'voided'] })),
    /status: the server may send \["voided"\], which the app does not know/,
  );
  // Never null on the server where the app accepts null is compatible (the app simply never sees the null).
  assert.equal(mutate((s) => (s.ContractActiveAttendance.properties.attendance = { $ref: '#/components/schemas/ContractAttendanceSummary' })), '');
  // number for integer (TypeScript has no integer) and a missing format are compatible; so is an extra server field.
  assert.equal(
    mutate((s) => {
      s.ContractOfferSummary.properties.estimatedPayPence = { type: 'number' };
      s.ContractOfferSummary.properties.shiftId = { type: 'string' };
      s.ContractOfferSummary.properties.offerKind = { type: 'string', enum: ['standard'] };
    }),
    '',
  );
});

test('a non-nullable contract field the server makes nullable through allOf fails; a nullable one does not', () => {
  const doc = goodDoc();
  doc.components.schemas.Real = structuredClone(doc.components.schemas.ContractAttendanceSummary);
  doc.components.schemas.ContractActiveAttendance.properties.attendance = { allOf: [{ $ref: '#/components/schemas/Real' }], nullable: true };
  assert.deepEqual(problemsOf(doc), [], 'the app accepts a null attendance');
  doc.components.schemas.ContractCurrentUser.properties.organisationId = { allOf: [{ $ref: '#/components/schemas/Real' }], nullable: true };
  assert.match(problemsOf(doc).join('\n'), /organisationId: the server may send null/);
});

test('union responses: every shape the server may send must be one the app parses', () => {
  const doc = goodDoc();
  const history = op(doc, 'GET /rest/v1/attendance/me/history').responses['200'].content['application/json'];
  // The page and the bare array, as the extractor writes a `Page | T[]` return type: fine.
  assert.deepEqual(problemsOf(doc), []);
  history.schema = { oneOf: [...history.schema.oneOf, { type: 'object', properties: { rows: { type: 'array' } }, required: ['rows'] }] };
  assert.match(problemsOf(doc).join('\n'), /history<server shape 3>\.data: required by the app/);
});

test('the live validator refuses broken bodies and honours nullable, formats, oneOf and enum', () => {
  const s = c.CONTRACT_COMPONENTS;
  const me = { $ref: '#/components/schemas/ContractCurrentUser' };
  const id = '0b5c8d36-9a55-4a8e-9b3e-6c3f9d1d7a21';
  assert.deepEqual(c.violations(s, me, { id: 'x', email: 'a@b', firstName: 'A', lastName: 'B', organisationId: id, roles: 'staff' }), [
    '$.id: not a uuid: x',
    '$.roles: expected array, got string',
  ]);
  assert.deepEqual(c.violations(s, me, { id }).filter((v) => /email|roles/.test(v)), ['$.email: required', '$.roles: required']);
  assert.deepEqual(c.violations(s, me, { id, email: 'e', firstName: 'A', lastName: 'B', organisationId: id, roles: [], isPlatformAdmin: null }), ['$.isPlatformAdmin: null is not allowed']);
  assert.deepEqual(c.violations(s, { type: 'integer', minimum: 0 }, 1.5), ['$: not an integer: 1.5']);
  assert.deepEqual(c.violations(s, { type: 'integer', minimum: 0 }, '12'), ['$: expected integer, got string']);
  assert.deepEqual(c.violations(s, { type: 'string', format: 'date' }, '2027-01-02T00:00:00Z'), ['$: not a date (YYYY-MM-DD): 2027-01-02T00:00:00Z']);
  assert.deepEqual(c.violations(s, { type: 'string', format: 'date-time' }, 'yesterday'), ['$: not an ISO date-time: yesterday']);
  assert.deepEqual(c.violations(s, { type: 'string', enum: ['a'] }, 'b'), ['$: "b" is not one of ["a"]']);
  assert.deepEqual(c.violations(s, { type: 'string', format: 'date-time', nullable: true }, null), []);
  const either = { oneOf: [{ type: 'object' }, { type: 'object', required: ['x'] }] };
  assert.equal(c.violations(s, either, { x: 1 }).length, 1, 'exclusive oneOf: two matches is a violation');
  assert.deepEqual(c.violations(s, either, { x: 1 }, '$', { exclusiveOneOf: false }), [], 'a TypeScript union: overlapping members are fine');
  assert.equal(c.violations(s, either, 3, '$', { exclusiveOneOf: false }).length, 1, 'still refused when no member matches');
  assert.deepEqual(c.violations(s, {}, { anything: [1, null] }), [], 'an unconstrained schema accepts anything');
  assert.deepEqual(c.violations(s, { $ref: '#/components/schemas/Nope' }, {}), ['$: unknown schema #/components/schemas/Nope']);
});

// ---- the Flutter scan ------------------------------------------------------------------------------------------------

function dartTree(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'staff-app-contract-'));
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
  return dir;
}

const mobileDoc = () => ({
  openapi: '3.0.3',
  paths: {
    '/rest/v1/auth/login': { post: { responses: {} } },
    '/rest/v1/auth/refresh': { post: { responses: {} } },
    '/rest/v1/auth/me': { get: { security: [{ bearer: [] }], 'x-mobile-application': ['staff_app'], responses: {} } },
    '/rest/v1/offers/mine': { get: { security: [{ bearer: [] }], 'x-mobile-application': ['staff_app'], responses: {} } },
    '/rest/v1/offers/{id}/accept': { post: { security: [{ bearer: [] }], 'x-mobile-application': ['staff_app'], responses: {} } },
    '/rest/v1/files/{id}': { get: { security: [{ bearer: [] }], 'x-mobile-application': ['staff_app'], responses: {} } },
    '/rest/v1/attendance/me/sync': { post: { security: [{ bearer: [] }], 'x-mobile-application': ['staff_app'], responses: {} } },
    '/rest/v1/shifts': { get: { security: [{ bearer: [] }], 'x-manager-application': true, responses: {} } },
  },
});

test('the scanner finds every call shape the app uses and normalises paths', () => {
  const dir = dartTree({
    'core/auth.dart': `final a = await api.get('/auth/me');\nawait api.post(\n  '/auth/login',\n  body: {},\n);\nfinal r = await _http\n  .post(\n    Uri.parse('$baseUrl/auth/refresh'),\n`,
    'features/offers/p.dart': `await _api.post('/offers/$offerId/accept');\nfinal rows = await fetchAllKeysetPages(\n  _api,\n  '/offers/mine',\n);\nawait provider.api.getBytes('/files/\${Uri.encodeComponent(id)}?v=2');\n`,
    'features/venue/v.dart': `all('/shifts', background: bg);\nfinal x = await api.get(path); // not a literal: skipped\n`,
    'core/sync.dart': `static const path = '/attendance/me/sync';\nFuture<void> f() => _api.post(\n  path,\n  body: {},\n);\n`,
  });
  const calls = c.scanMobileCalls(dir).map((x) => `${x.method} ${x.path} ${x.file}:${x.line}`).sort();
  assert.deepEqual(calls, [
    'get /rest/v1/auth/me core/auth.dart:1',
    'get /rest/v1/files/{} features/offers/p.dart:6',
    'get /rest/v1/offers/mine features/offers/p.dart:2',
    'get /rest/v1/shifts features/venue/v.dart:1',
    'post /rest/v1/attendance/me/sync core/sync.dart:2',
    'post /rest/v1/auth/login core/auth.dart:2',
    'post /rest/v1/auth/refresh core/auth.dart:6',
    'post /rest/v1/offers/{}/accept features/offers/p.dart:1',
  ]);
  assert.equal(c.normaliseAppPath('$path?x'), undefined);
});

test('app calls: a missing route, a wrong method, a route no phone may call, a stale known mismatch, too few calls', () => {
  const doc = mobileDoc();
  const call = (method, p, file = 'features/offers/f.dart') => ({ method, path: p, raw: p, file, line: 1 });
  const none = { known: {}, actions: {} };
  assert.deepEqual(c.mobileCallProblems(doc, [call('get', '/rest/v1/auth/me'), call('post', '/rest/v1/offers/{}/accept')], none), []);
  assert.match(c.mobileCallProblems(doc, [call('get', '/rest/v1/auth/whoami')], none)[0], /no route \/rest\/v1\/auth\/whoami/);
  assert.match(c.mobileCallProblems(doc, [call('post', '/rest/v1/auth/me')], none)[0], /the server has GET \/rest\/v1\/auth\/me, not POST/);
  assert.match(c.mobileCallProblems(doc, [call('get', '/rest/v1/shifts')], none)[0], /no @MobileApplication naming staff_app/);
  const refused = { 'GET /rest/v1/shifts': { kind: 'refused', reason: 'reported' } };
  assert.deepEqual(c.mobileCallProblems(doc, [call('get', '/rest/v1/shifts')], { ...none, known: refused }), []);
  assert.match(c.mobileCallProblems(doc, [call('get', '/rest/v1/auth/me')], { ...none, known: refused })[0], /names GET \/rest\/v1\/shifts \(refused\), but no app call of it fails that way/);
  // A waiver covers only the failure it names: the route vanishing entirely is a new problem.
  const gone = mobileDoc();
  delete gone.paths['/rest/v1/shifts'];
  const p = c.mobileCallProblems(gone, [call('get', '/rest/v1/shifts')], { ...none, known: refused });
  assert.equal(p.length, 2);
  assert.match(p[0], /no route \/rest\/v1\/shifts/);
  assert.match(c.mobileCallProblems(doc, [], { ...none, minimumCalls: 5 })[0], /found 0 API calls/);
});

test('app calls: the calling app must be named, by folder; the most specific route decides', () => {
  const doc = mobileDoc();
  doc.paths['/rest/v1/venue/only'] = { get: { security: [{ bearer: [] }], 'x-mobile-application': ['venue_manager_app'], responses: {} } };
  doc.paths['/rest/v1/offers/{id}'] = { get: { security: [{ bearer: [] }], 'x-manager-application': true, responses: {} } };
  const none = { known: {}, actions: {} };
  const call = (method, p, file) => ({ method, path: p, raw: p, file, line: 1 });
  assert.equal(c.appTargetOf('features/venue_manager/x.dart'), 'venue_manager_app');
  assert.equal(c.appTargetOf('core/auth/auth_provider.dart'), 'staff_app');
  assert.deepEqual(c.mobileCallProblems(doc, [call('get', '/rest/v1/venue/only', 'features/venue_manager/v.dart')], none), []);
  assert.match(c.mobileCallProblems(doc, [call('get', '/rest/v1/venue/only', 'features/home/h.dart')], none)[0], /naming staff_app/);
  // `/offers/mine` (literal) beats `/offers/{id}` (manager only); an interpolated `/offers/$id` hits `/offers/{id}` first.
  assert.deepEqual(c.mobileCallProblems(doc, [call('get', '/rest/v1/offers/mine', 'features/offers/o.dart')], none), []);
  assert.match(c.mobileCallProblems(doc, [call('get', '/rest/v1/offers/{}', 'features/offers/o.dart')], none)[0], /\/rest\/v1\/offers\/\{id\} has no @MobileApplication/);
  assert.equal(c.matchScore('/rest/v1/offers/{}', '/rest/v1/offers/{id}'), 9);
  assert.equal(c.matchScore('/rest/v1/offers/{}', '/rest/v1/offers/mine'), 8);
  assert.equal(c.matchScore('/rest/v1/offers/x{}', '/rest/v1/offers/mine'), -1);
});

test('app calls: an interpolated action expands to the paths the app really sends; a stale expansion fails', () => {
  const doc = mobileDoc();
  doc.paths['/rest/v1/offers/{id}/withdraw'] = { post: { security: [{ bearer: [] }], 'x-manager-application': true, responses: {} } };
  const call = { method: 'post', path: '/rest/v1/offers/{}/{}', raw: "/offers/$id/$action", file: 'features/offers/p.dart', line: 1 };
  assert.match(c.mobileCallProblems(doc, [call], { known: {}, actions: {} })[0], /offers\/\{id\}\/withdraw has no @MobileApplication/);
  assert.deepEqual(c.mobileCallProblems(doc, [call], { known: {}, actions: { 'POST /rest/v1/offers/{}/{}': ['/rest/v1/offers/{}/accept'] } }), []);
  assert.match(c.mobileCallProblems(doc, [], { minimumCalls: 0, known: {}, actions: { 'POST /rest/v1/offers/{}/{}': ['/rest/v1/offers/{}/accept'] } }).join('\n'), /INTERPOLATED_ACTIONS names POST/);
});

test('every known mismatch carries its failure kind and a reason', () => {
  for (const [key, waiver] of Object.entries(c.KNOWN_CALL_MISMATCHES)) {
    assert.match(key, /^(GET|POST|PUT|PATCH|DELETE) \/rest\/v1\//);
    assert.ok(['no-route', 'wrong-method', 'refused'].includes(waiver.kind), `${key}: kind`);
    assert.ok(waiver.reason.length > 40, `${key}: give the reason and where it is tracked`);
  }
  for (const [key, reason] of Object.entries(c.UNTYPED_IN_DOCUMENT)) {
    assert.match(key, /^(GET|POST|PUT|PATCH|DELETE) \/rest\/v1\//);
    assert.ok(reason.length > 40, `${key}: give the reason`);
  }
});
