#!/usr/bin/env node
'use strict';
// node tools/api-breaking-changes/staff-app-contract.cjs --openapi <head.openapi.json> [--mobile <packages/rab-mobile/lib>]
//                                                          [--summary <out.md>]
//
// Staff app contract (owner decision Q15f: PR #287's Staff app contract tests, re-done on top of #638's extractor). The
// Staff app (packages/rab-mobile) is installed on phones and lags behind the server, so what it parses from a response is a
// contract the server must keep. This file holds that contract and checks it three ways:
//
//   1. STATIC, against the OpenAPI document extract-openapi.cjs reads from the server's TypeScript source (--openapi):
//      every contract endpoint exists with its success status, a Staff app token may call it (JwtAuthGuard + a
//      @MobileApplication that names staff_app; the sign-in is public), and the handler's declared response type gives
//      every field the app requires, with a compatible type, never `null` where the app does not accept null and never an
//      enum value the app does not know (staticProblems).
//   2. STATIC, against the Flutter source (--mobile): every API call the app makes with a literal path (ApiClient
//      get/getBytes/downloadFile/openStream/post/put/patch, and the raw refresh/logout calls) names a route the document
//      has, with that method, and an authenticated route lets a mobile token in (mobileCallProblems).
//   3. LIVE, in packages/rab-server/src/__tests__/integration/staff-app-contract.integration.spec.ts (ci-server
//      `staff-app-contract`): real requests made the way the app makes them; each body must validate against the
//      contract schema AND against the document's schema for that operation (violations).
//
// Exit 0: the contract holds. Exit 1: it does not (every problem listed). Exit 2: bad arguments or an unreadable file.
// Nothing here is a required check (ci-breaking-changes and the ci-server job are both outside the required gates).
// Node built-ins only.

const fs = require('node:fs');
const path = require('node:path');

// ---- the contract: what the Staff app parses ------------------------------------------------------------------------
// Written from packages/rab-mobile/lib (core/models, the feature providers, core/auth/auth_provider.dart). A field the app
// casts without a null check is `required`; a field it reads as optional is listed but not required, and `nullable` where
// the app accepts null. Extra fields are allowed (the server may add fields, never remove or retype one). Changing one of
// these is a breaking API change for every app version in the field: change the schema here, the app and the server
// together.

const uuid = { type: 'string', format: 'uuid' };
const dateTime = { type: 'string', format: 'date-time' };
const nullableDateTime = { type: 'string', format: 'date-time', nullable: true };
const nullableString = { type: 'string', nullable: true };
const date = { type: 'string', format: 'date' };
const pence = { type: 'integer', minimum: 0 };
const ref = (name) => ({ $ref: `#/components/schemas/${name}` });
const page = (item) => ({
  type: 'object',
  required: ['data'],
  properties: { data: { type: 'array', items: ref(item) }, nextCursor: nullableString },
});

const CONTRACT_COMPONENTS = {
  ContractLoginResponse: {
    type: 'object',
    description: 'A completed password sign-in. A mobile client (X-Client-Platform: mobile) also receives its refresh token here.',
    required: ['accessToken'],
    properties: { accessToken: { type: 'string', minLength: 1 }, refreshToken: { type: 'string', minLength: 1 } },
  },
  ContractCurrentUser: {
    type: 'object',
    required: ['id', 'email', 'firstName', 'lastName', 'organisationId', 'roles'],
    properties: {
      id: uuid,
      email: { type: 'string' },
      firstName: { type: 'string' },
      lastName: { type: 'string' },
      organisationId: uuid,
      roles: { type: 'array', items: { type: 'string' } },
      mustResetPassword: { type: 'boolean' },
      isPlatformAdmin: { type: 'boolean' },
    },
  },
  ContractNotification: {
    type: 'object',
    required: ['id', 'type', 'title', 'message', 'createdAt'],
    properties: { id: uuid, type: { type: 'string' }, title: { type: 'string' }, message: { type: 'string' }, readAt: nullableDateTime, createdAt: dateTime },
  },
  ContractUnreadCount: { type: 'object', required: ['count'], properties: { count: { type: 'integer', minimum: 0 } } },
  ContractShiftPresentation: {
    type: 'object',
    required: ['state', 'homeLabel', 'isToday', 'serverNow'],
    properties: {
      state: { type: 'string' },
      homeLabel: { type: 'string' },
      isToday: { type: 'boolean' },
      serverNow: dateTime,
      clockInAt: nullableDateTime,
      nextTransitionAt: nullableDateTime,
      closedReason: nullableString,
      canAccept: { type: 'boolean', nullable: true },
    },
  },
  ContractOfferSummary: {
    type: 'object',
    required: ['id', 'status', 'sentAt', 'expiresAt', 'estimatedPayPence', 'shiftId', 'startsAt', 'endsAt', 'venueName', 'roleName', 'staffProfileId', 'staffName', 'payRatePence'],
    properties: {
      id: uuid,
      status: { type: 'string' },
      sentAt: dateTime,
      expiresAt: dateTime,
      respondedAt: nullableDateTime,
      declineReason: nullableString,
      staffAcceptedAt: nullableDateTime,
      managerConfirmedAt: nullableDateTime,
      managerRejectedAt: nullableDateTime,
      rejectionReason: nullableString,
      estimatedPayPence: pence,
      shiftId: uuid,
      startsAt: dateTime,
      endsAt: dateTime,
      venueName: { type: 'string' },
      roleName: { type: 'string' },
      staffProfileId: uuid,
      staffName: { type: 'string' },
      payRatePence: pence,
      venueAddress: nullableString,
      shiftNotes: nullableString,
      venuePhotoFileId: nullableString,
      presentation: { allOf: [ref('ContractShiftPresentation')], nullable: true },
      checkInRequired: { type: 'boolean' },
      checkedInAt: nullableDateTime,
      checkInSource: nullableString,
      geofenceEnforced: { type: 'boolean', nullable: true },
      approvalDeadlineAt: nullableDateTime,
      awaitingManagerConfirmation: { type: 'boolean', nullable: true },
      closedReason: nullableString,
      canConfirm: { type: 'boolean', nullable: true },
      canAccept: { type: 'boolean', nullable: true },
    },
  },
  ContractAttendanceSummary: {
    type: 'object',
    required: ['id', 'status', 'clockInAt', 'shiftId', 'startsAt', 'endsAt', 'venueName', 'roleName', 'staffProfileId', 'staffName'],
    properties: {
      id: uuid,
      status: { type: 'string' },
      clockInAt: dateTime,
      clockOutAt: nullableDateTime,
      workedMinutes: { type: 'integer', nullable: true },
      earnedPence: { type: 'integer', nullable: true },
      breakMinutes: { type: 'integer', nullable: true },
      locationVerified: { type: 'boolean', nullable: true },
      clockOutMethod: nullableString,
      shiftId: uuid,
      startsAt: dateTime,
      endsAt: dateTime,
      venueName: { type: 'string' },
      roleName: { type: 'string' },
      staffProfileId: uuid,
      staffName: { type: 'string' },
      venuePhotoFileId: nullableString,
      payrollStatus: nullableString,
      payrollApprovedPence: { type: 'integer', nullable: true },
      clockInMethod: nullableString,
      checkInRequired: { type: 'boolean', nullable: true },
      checkedInAt: nullableDateTime,
      checkInSource: nullableString,
    },
  },
  ContractActiveAttendance: {
    type: 'object',
    description: 'The running shift timer renders serverNow − clockInAt from this response, never device time.',
    required: ['attendance', 'serverNow'],
    properties: {
      attendance: { allOf: [ref('ContractAttendanceSummary')], nullable: true },
      serverNow: dateTime,
      clockInEarlyMinutes: { type: 'integer', minimum: 0 },
      locationEvidence: {
        type: 'object',
        required: ['maxAccuracyM', 'maxAgeSeconds', 'maxFutureSkewSeconds'],
        properties: { maxAccuracyM: { type: 'number' }, maxAgeSeconds: { type: 'number' }, maxFutureSkewSeconds: { type: 'number' } },
      },
    },
  },
  ContractPayslip: {
    type: 'object',
    required: ['period', 'payday', 'status'],
    properties: {
      payslipId: { ...uuid, nullable: true },
      runId: { ...uuid, nullable: true },
      period: { type: 'object', required: ['start', 'end'], properties: { id: uuid, start: date, end: date } },
      payday: date,
      status: { type: 'string', enum: ['upcoming', 'processing', 'available', 'paid'] },
      shiftCount: { type: 'integer', minimum: 0 },
      grossPence: pence,
      netPence: { ...pence, nullable: true },
      netSource: nullableString,
      document: {
        type: 'object',
        nullable: true,
        required: ['fileId'],
        properties: { fileId: uuid, filename: nullableString, version: { type: 'integer' }, uploadedAt: dateTime },
      },
      paidAt: nullableDateTime,
    },
  },
  ContractMyPayslips: {
    type: 'object',
    required: ['data', 'unallocated'],
    properties: {
      data: { type: 'array', items: ref('ContractPayslip') },
      unallocated: { type: 'object', required: ['shiftCount', 'grossPence'], properties: { shiftCount: { type: 'integer', minimum: 0 }, grossPence: pence } },
    },
  },
};

/**
 * `METHOD /path` (OpenAPI path syntax) → the response the Staff app relies on. `public: true` = called before sign-in (no
 * JwtAuthGuard); every other entry must be reachable with a Staff app token.
 */
const CONTRACT_RESPONSES = {
  'POST /rest/v1/auth/login': { status: '200', public: true, description: 'Signed in (no second factor pending).', schema: ref('ContractLoginResponse') },
  'GET /rest/v1/auth/me': { status: '200', description: 'The signed-in account.', schema: ref('ContractCurrentUser') },
  'GET /rest/v1/notifications': { status: '200', description: "The caller's notifications, newest first.", schema: { type: 'array', items: ref('ContractNotification') } },
  'GET /rest/v1/notifications/unread-count': { status: '200', description: 'Unread notifications of the caller.', schema: ref('ContractUnreadCount') },
  'GET /rest/v1/offers/mine': {
    status: '200',
    description: "The caller's offers and shifts. With `limit`, `cursor` or `scope`: a keyset page; without: the bare array older installed apps read.",
    schema: { oneOf: [page('ContractOfferSummary'), { type: 'array', items: ref('ContractOfferSummary') }] },
  },
  'GET /rest/v1/attendance/me/active': { status: '200', description: "The caller's running attendance (or null) with the server clock.", schema: ref('ContractActiveAttendance') },
  'GET /rest/v1/attendance/me/history': {
    status: '200',
    description: "The caller's past attendance. With `limit` or `cursor`: a keyset page; without: the bare array older installed apps read.",
    schema: { oneOf: [page('ContractAttendanceSummary'), { type: 'array', items: ref('ContractAttendanceSummary') }] },
  },
  'GET /rest/v1/payroll/me/payslips': { status: '200', description: "The caller's official payslips, newest payday first.", schema: ref('ContractMyPayslips') },
};

/**
 * Contract endpoints whose handler writes its own response (`@Res()`), so the static document cannot type the body
 * (content type any, schema `{}`). Only the live test checks these. The static check fails if one of them becomes typed (drop it from this
 * list, so the static check covers it) or if another contract endpoint becomes untyped.
 */
const UNTYPED_IN_DOCUMENT = {
  'GET /rest/v1/notifications': 'NotificationController writes the response itself (@Res, conditional ETag / 304)',
  'GET /rest/v1/notifications/unread-count': 'NotificationController writes the response itself (@Res, conditional ETag / 304)',
};

// ---- schema helpers -------------------------------------------------------------------------------------------------

const METHODS = ['get', 'put', 'post', 'delete', 'patch', 'options', 'head'];
const isUnconstrained = (s) => !s || Object.keys(s).filter((k) => k !== 'description').length === 0;
const refName = (r) => r.replace('#/components/schemas/', '');

/** Follows `$ref`s and folds `{ allOf: [X], nullable: true }` into X + nullable, so both sides compare as plain schemas. */
function resolve(schemas, schema, seen = new Set()) {
  let s = schema || {};
  let nullable = false;
  for (let i = 0; i < 20; i++) {
    if (s.nullable === true) nullable = true;
    if (typeof s.$ref === 'string') {
      const name = refName(s.$ref);
      if (seen.has(name) || !schemas[name]) return { schema: s, nullable, missing: !schemas[name] ? s.$ref : undefined };
      seen.add(name);
      s = schemas[name];
      continue;
    }
    if (Array.isArray(s.allOf) && s.allOf.length === 1 && !s.type && !s.properties) {
      s = s.allOf[0];
      continue;
    }
    break;
  }
  return { schema: s, nullable: nullable || s.nullable === true };
}

const alternatives = (schemas, schema) => {
  const r = resolve(schemas, schema);
  if (Array.isArray(r.schema.oneOf)) return r.schema.oneOf.map((alt) => ({ schema: alt, nullable: r.nullable }));
  if (Array.isArray(r.schema.anyOf)) return r.schema.anyOf.map((alt) => ({ schema: alt, nullable: r.nullable }));
  return [{ schema, nullable: false }];
};

const typeCompatible = (want, got) => want === got || (want === 'integer' && got === 'number') || (want === 'number' && got === 'integer');

/**
 * Problems that make the server's declared schema `doc` unsafe for a client that parses `contract`. An unconstrained
 * server schema (`{}`: the extractor could not type it) is never a problem here, only a note: the live test covers it.
 */
function compatibility(docSchemas, contract, doc, at, notes, depth = 0) {
  if (depth > 30) return [];
  const c = resolve(CONTRACT_COMPONENTS, contract);
  const d = resolve(docSchemas, doc);
  if (d.missing) return [`${at}: the document refers to a missing schema ${d.missing}`];
  if (isUnconstrained(d.schema)) {
    notes.push(`${at}: the server's type is unconstrained here; only the live test checks it`);
    return [];
  }
  const problems = [];
  if (d.nullable && !c.nullable) problems.push(`${at}: the server may send null; the app does not accept null here`);

  const cAlts = Array.isArray(c.schema.oneOf) ? c.schema.oneOf : null;
  const dAlts = Array.isArray(d.schema.oneOf) || Array.isArray(d.schema.anyOf) ? alternatives(docSchemas, d.schema) : null;
  if (cAlts || dAlts) {
    // Every shape the server may send must be one the app can parse.
    for (const [i, dAlt] of (dAlts || [{ schema: d.schema }]).entries()) {
      const tries = (cAlts || [c.schema]).map((cAlt) => {
        const n = [];
        return { p: compatibility(docSchemas, cAlt, dAlt.schema, dAlts ? `${at}<server shape ${i + 1}>` : at, n, depth + 1), n };
      });
      const ok = tries.find((t) => t.p.length === 0);
      if (ok) notes.push(...ok.n);
      else problems.push(...tries.reduce((best, t) => (t.p.length < best.p.length ? t : best)).p);
    }
    return problems;
  }

  const want = c.schema.type;
  const got = d.schema.type;
  if (want && got && !typeCompatible(want, got)) return [...problems, `${at}: the app reads ${want}, the server declares ${got}`];
  if (want && !got) {
    notes.push(`${at}: the server declares no type`);
    return problems;
  }
  if (want === 'string' && c.schema.format && d.schema.format && c.schema.format !== d.schema.format) {
    problems.push(`${at}: the app parses format ${c.schema.format}, the server declares ${d.schema.format}`);
  }
  if (Array.isArray(d.schema.enum)) {
    if (Array.isArray(c.schema.enum)) {
      const unknown = d.schema.enum.filter((v) => !c.schema.enum.includes(v));
      if (unknown.length) problems.push(`${at}: the server may send ${JSON.stringify(unknown)}, which the app does not know`);
    }
  } else if (Array.isArray(c.schema.enum)) {
    notes.push(`${at}: the app knows only ${JSON.stringify(c.schema.enum)}; the server declares no enum`);
  }
  if (want === 'array') {
    problems.push(...compatibility(docSchemas, c.schema.items || {}, d.schema.items || {}, `${at}[]`, notes, depth + 1));
  } else if (want === 'object') {
    const dProps = d.schema.properties || {};
    const dRequired = new Set(d.schema.required || []);
    const cRequired = new Set(c.schema.required || []);
    for (const [name, cProp] of Object.entries(c.schema.properties || {})) {
      const where = `${at}.${name}`;
      if (!(name in dProps)) {
        if (cRequired.has(name)) problems.push(`${where}: required by the app, not in the server's response type`);
        else notes.push(`${where}: read by the app (optional), not in the server's response type`);
        continue;
      }
      if (cRequired.has(name) && !dRequired.has(name)) problems.push(`${where}: required by the app, optional in the server's response type`);
      problems.push(...compatibility(docSchemas, cProp, dProps[name], where, notes, depth + 1));
    }
    for (const name of cRequired) {
      if (!(name in (c.schema.properties || {}))) problems.push(`${at}.${name}: the contract requires it but does not describe it`);
    }
  }
  return problems;
}

/** The application/json response schema of `op` for `status`, or `undefined` when the document does not type it. */
function responseSchema(op, status) {
  const content = op?.responses?.[status]?.content || {};
  const json = content['application/json']?.schema;
  return json && !isUnconstrained(json) ? json : undefined;
}

/** Check 1: the contract against the document. Returns { problems, notes }. */
function staticProblems(doc) {
  const problems = [];
  const notes = [];
  const schemas = doc?.components?.schemas || {};
  for (const [key, contract] of Object.entries(CONTRACT_RESPONSES)) {
    const [method, route] = key.split(' ');
    const op = doc?.paths?.[route]?.[method.toLowerCase()];
    if (!op) {
      problems.push(`${key}: no such operation in the document (the Staff app calls it)`);
      continue;
    }
    if (!op.responses?.[contract.status]) {
      problems.push(`${key}: success status is ${Object.keys(op.responses || {}).join('/') || 'none'}, the app expects ${contract.status}`);
    }
    if (contract.public) {
      if (op.security?.length) problems.push(`${key}: now needs authentication; the app calls it before sign-in`);
    } else {
      if (!op.security?.length) problems.push(`${key}: no JwtAuthGuard in the document; the app calls it with a Staff app token`);
      if (!(op['x-mobile-application'] || []).includes('staff_app')) {
        problems.push(`${key}: @MobileApplication does not name staff_app, so JwtAuthGuard refuses a Staff app token here`);
      }
    }
    const schema = responseSchema(op, contract.status);
    if (!schema) {
      if (!UNTYPED_IN_DOCUMENT[key]) problems.push(`${key}: the document does not type this response; type the handler, or list it in UNTYPED_IN_DOCUMENT with the reason`);
      continue;
    }
    if (UNTYPED_IN_DOCUMENT[key]) problems.push(`${key}: the document types this response now; remove it from UNTYPED_IN_DOCUMENT so the static check covers it`);
    problems.push(...compatibility(schemas, contract.schema, schema, key, notes));
  }
  for (const key of Object.keys(UNTYPED_IN_DOCUMENT)) if (!CONTRACT_RESPONSES[key]) problems.push(`UNTYPED_IN_DOCUMENT names ${key}, which is not a contract endpoint`);
  return { problems, notes };
}

// ---- check 2: the Flutter app's calls -------------------------------------------------------------------------------

const CLIENT_METHODS = { get: 'get', getBytes: 'get', downloadFile: 'get', openStream: 'get', post: 'post', put: 'put', patch: 'patch', delete: 'delete' };
// `api.get('/x')`, `_api.post(\n '/x'`, `provider.api.patch('/x'`: the ApiClient calls with a literal path.
const API_CALL = /(?:\b_?api|\.api)\s*\.\s*(get|getBytes|downloadFile|openStream|post|put|patch|delete)\s*\(\s*'([^']*)'/g;
// ApiClient's own refresh/logout exchanges: `_http.post(Uri.parse('$baseUrl/auth/refresh')`.
const RAW_CALL = /\b_http\s*\.\s*(get|post|put|patch|delete)\s*\(\s*Uri\.parse\(\s*'\$baseUrl([^'$?]*)'/g;
// The GET pagers: core/polling/keyset_pages.dart `fetchAllKeysetPages(_api, '/x')` / `fetchFirstKeysetPage(_api, '/x')`,
// and the Venue manager provider's offset pager `all('/x')` (VenueManagerProvider.all, a GET per page).
const PAGER_CALL = /\b(fetchAllKeysetPages|fetchFirstKeysetPage|all)\s*\(\s*(?:[A-Za-z_][A-Za-z0-9_.]*\s*,\s*)?'([^']*)'/g;
// A client class that names its one path in a constant: `static const path = '/x';` ... `_api.post(path`.
const CONST_PATH = /\bstatic\s+const\s+path\s*=\s*'([^']*)'\s*;/;
const CONST_PATH_CALL = /(?:\b_?api|\.api)\s*\.\s*(get|post|put|patch|delete)\s*\(\s*path\b/g;

function listDart(dir, acc = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) listDart(p, acc);
    else if (e.name.endsWith('.dart') && !e.name.endsWith('.g.dart')) acc.push(p);
  }
  return acc;
}

/** `/offers/$offerId/${x}?a=1` → `/rest/v1/offers/{}/{}`; `undefined` for a path that does not start with a literal `/`. */
function normaliseAppPath(raw) {
  if (!raw.startsWith('/')) return undefined;
  const p = raw.split('?')[0].replace(/\$\{[^}]*\}|\$[A-Za-z_][A-Za-z0-9_]*/g, '{}');
  return `/rest/v1${p}`.replace(/\/+$/, '') || '/';
}

/** Every literal-path API call in the Flutter source: { method, path, raw, file, line }. */
function scanMobileCalls(libDir) {
  const calls = [];
  for (const file of listDart(libDir)) {
    const text = fs.readFileSync(file, 'utf8');
    const rel = path.relative(libDir, file).split(path.sep).join('/');
    const lineOf = (index) => text.slice(0, index).split('\n').length;
    for (const [re, methodOf] of [
      [API_CALL, (m) => CLIENT_METHODS[m]],
      [RAW_CALL, (m) => m],
      [PAGER_CALL, () => 'get'],
    ]) {
      re.lastIndex = 0;
      for (let m; (m = re.exec(text)); ) {
        const p = normaliseAppPath(m[2]);
        if (!p) continue;
        calls.push({ method: methodOf(m[1]), path: p, raw: m[2], file: rel, line: lineOf(m.index) });
      }
    }
    const constant = CONST_PATH.exec(text);
    if (constant) {
      CONST_PATH_CALL.lastIndex = 0;
      for (let m; (m = CONST_PATH_CALL.exec(text)); ) {
        const p = normaliseAppPath(constant[1]);
        if (p) calls.push({ method: m[1], path: p, raw: constant[1], file: rel, line: lineOf(m.index) });
      }
    }
  }
  return calls;
}

/**
 * How well the app path fits the document route, as Nest's router would match it, or -1 when it does not: an equal
 * literal segment scores 2, an app `{}` (interpolated) segment against a route parameter 1, an app `{}` against a literal
 * or an app literal against a route parameter 0.
 */
function matchScore(appPath, docPath) {
  const a = appPath.split('/');
  const d = docPath.split('/');
  if (a.length !== d.length) return -1;
  let score = 0;
  for (let i = 0; i < a.length; i++) {
    const param = /^\{[^}]+\}$/.test(d[i]);
    if (a[i] === d[i]) score += 2;
    else if (a[i] === '{}') score += param ? 1 : 0;
    else if (!(param && a[i] !== '')) return -1;
  }
  return score;
}

/** The mobile application a Flutter file belongs to: features/venue_manager is the Venue manager app, the rest the Staff app. */
const appTargetOf = (file) => (file.startsWith('features/venue_manager/') ? 'venue_manager_app' : 'staff_app');

/**
 * Known mismatches between an app call and the server: `METHOD <normalised app path>` → the failure expected (`no-route`,
 * `wrong-method` or `refused`) and its reason and where it is tracked. Only that failure is waived; the check fails when
 * the call no longer fails that way (fixed, changed or gone): update or remove the entry then. Never add one to make the
 * check pass without reporting it.
 */
const KNOWN_CALL_MISMATCHES = {
  'POST /rest/v1/attendance/me/sync': {
    kind: 'no-route',
    reason:
      'Offline attendance (M4, core/offline_sync): the app side ships inert behind a build flag; the server route does not ' +
      'exist yet. Owner HARD RULE 2026-11-21: offline stays off until M5 payroll adjustments exist and /attendance/me/sync is ' +
      'pen-tested (env.validation.ts).',
  },
  'POST /rest/v1/shifts/{}/offers/bulk': {
    kind: 'refused',
    reason:
      'Venue manager app (features/venue_manager): OfferController.sendBulk is @ManagerApplication (manager web only), so a ' +
      'venue_manager_app token is refused with 403. Found by this check on 2027-01-02 and reported to the owner; a server ' +
      'permission change, not decided here.',
  },
};

/**
 * Calls whose interpolated segment names an action rather than an id: `METHOD <normalised app path>` → the concrete paths
 * the app really sends, read from its source. Each is checked on its own. Stale entries (no such call any more) fail.
 */
const INTERPOLATED_ACTIONS = {
  // features/offers/offers_provider.dart respond(offerId, action): action is 'accept' or 'decline'
  // (schedule_offers_screen.dart, schedule_offer_detail_screen.dart via offer_response_feedback.dart respondToOffer).
  'POST /rest/v1/offers/{}/{}': ['/rest/v1/offers/{}/accept', '/rest/v1/offers/{}/decline'],
};

/**
 * Check 2: every app call names a route of the document, with its method, that the calling app's token may call. When an
 * interpolated segment leaves several routes equally likely, every one of them must admit the app.
 */
function mobileCallProblems(doc, scanned, { minimumCalls = 1, known = KNOWN_CALL_MISMATCHES, actions = INTERPOLATED_ACTIONS } = {}) {
  const problems = [];
  const knownSeen = new Set();
  if (scanned.length < minimumCalls) problems.push(`found ${scanned.length} API calls in the Flutter source, expected at least ${minimumCalls}: the scanner no longer sees them`);
  const ops = [];
  for (const [p, item] of Object.entries(doc?.paths || {})) for (const m of METHODS) if (item?.[m]) ops.push({ method: m, path: p, op: item[m] });
  const actionsSeen = new Set();
  const calls = scanned.flatMap((call) => {
    const expand = actions[`${call.method.toUpperCase()} ${call.path}`];
    if (!expand) return [call];
    actionsSeen.add(`${call.method.toUpperCase()} ${call.path}`);
    return expand.map((p) => ({ ...call, path: p }));
  });
  for (const key of Object.keys(actions)) if (!actionsSeen.has(key)) problems.push(`INTERPOLATED_ACTIONS names ${key}, but the app no longer makes that call: update or remove the entry`);
  for (const call of calls) {
    const where = `${call.file}:${call.line} ${call.method.toUpperCase()} '${call.raw}'`;
    const key = `${call.method.toUpperCase()} ${call.path}`;
    const target = appTargetOf(call.file);
    const samePath = ops.map((o) => ({ ...o, score: matchScore(call.path, o.path) })).filter((o) => o.score >= 0);
    const sameMethod = samePath.filter((o) => o.method === call.method);
    const best = Math.max(...sameMethod.map((o) => o.score));
    const candidates = sameMethod.filter((o) => o.score === best);
    let kind;
    let problem;
    if (!samePath.length) [kind, problem] = ['no-route', `${where}: no route ${call.path} in the server's document`];
    else if (!sameMethod.length) {
      kind = 'wrong-method';
      problem = `${where}: the server has ${[...new Set(samePath.map((o) => o.method.toUpperCase()))].join('/')} ${call.path}, not ${call.method.toUpperCase()}`;
    } else {
      const refused = candidates.filter((o) => o.op.security?.length && !(o.op['x-mobile-application'] || []).includes(target));
      if (refused.length) {
        kind = 'refused';
        problem = `${where}: ${refused.map((o) => o.path).join(', ')} has no @MobileApplication naming ${target}, so JwtAuthGuard refuses this app's token`;
      }
    }
    const waiver = known[key];
    if (waiver && waiver.kind === kind) knownSeen.add(key);
    else if (problem) problems.push(problem);
  }
  for (const [key, waiver] of Object.entries(known)) {
    if (!knownSeen.has(key)) problems.push(`KNOWN_CALL_MISMATCHES names ${key} (${waiver.kind}), but no app call of it fails that way any more: update or remove the entry`);
  }
  return problems;
}

// ---- check 3 helper: a small OpenAPI 3.0 validator for live bodies ---------------------------------------------------

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/;

/**
 * Every way `value` violates `schema` (the subset of OpenAPI 3.0 the contract and extract-openapi.cjs use), with its
 * JSON path. `schemas` resolves `$ref`. `exclusiveOneOf`: oneOf must match exactly one alternative (the contract's page
 * vs bare-array shapes are exclusive); off, oneOf means "at least one" (the extractor writes a TypeScript union as oneOf,
 * and union members may overlap).
 */
function violations(schemas, schema, value, at = '$', { exclusiveOneOf = true } = {}) {
  const opts = { exclusiveOneOf };
  if (!schema || typeof schema !== 'object') return [];
  if (typeof schema.$ref === 'string') {
    const target = schemas[refName(schema.$ref)];
    if (!target) return [`${at}: unknown schema ${schema.$ref}`];
    if (value === null && schema.nullable === true) return [];
    return violations(schemas, target, value, at, opts);
  }
  if (value === null) {
    if (schema.nullable === true) return [];
    if (isUnconstrained(schema)) return [];
    return [`${at}: null is not allowed`];
  }
  if (Array.isArray(schema.allOf)) {
    const errors = schema.allOf.flatMap((s) => violations(schemas, s, value, at, opts));
    if (errors.length) return errors;
  }
  for (const key of ['oneOf', 'anyOf']) {
    if (!Array.isArray(schema[key])) continue;
    const results = schema[key].map((s) => violations(schemas, s, value, at, opts));
    const matching = results.filter((r) => r.length === 0).length;
    const exact = key === 'oneOf' && exclusiveOneOf;
    if (exact ? matching !== 1 : matching === 0) {
      return [`${at}: matches ${matching} of ${results.length} ${key} alternatives (${results.map((r) => r[0] ?? 'ok').join(' | ')})`];
    }
  }
  const errors = [];
  const type = schema.type;
  if (type === 'object') {
    if (typeof value !== 'object' || Array.isArray(value)) return [`${at}: expected object, got ${Array.isArray(value) ? 'array' : typeof value}`];
    for (const key of schema.required || []) if (!(key in value)) errors.push(`${at}.${key}: required`);
    for (const [key, child] of Object.entries(schema.properties || {})) {
      if (key in value && value[key] !== undefined) errors.push(...violations(schemas, child, value[key], `${at}.${key}`, opts));
    }
  } else if (type === 'array') {
    if (!Array.isArray(value)) return [`${at}: expected array, got ${typeof value}`];
    if (schema.items) value.forEach((item, i) => errors.push(...violations(schemas, schema.items, item, `${at}[${i}]`, opts)));
  } else if (type === 'string') {
    if (typeof value !== 'string') return [`${at}: expected string, got ${typeof value}`];
    if (schema.format === 'uuid' && !UUID.test(value)) errors.push(`${at}: not a uuid: ${value}`);
    if (schema.format === 'date' && !DATE.test(value)) errors.push(`${at}: not a date (YYYY-MM-DD): ${value}`);
    if (schema.format === 'date-time' && (!DATE_TIME.test(value) || Number.isNaN(Date.parse(value)))) errors.push(`${at}: not an ISO date-time: ${value}`);
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) errors.push(`${at}: shorter than ${schema.minLength}`);
  } else if (type === 'integer' || type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) return [`${at}: expected ${type}, got ${typeof value}`];
    if (type === 'integer' && !Number.isInteger(value)) errors.push(`${at}: not an integer: ${value}`);
    if (typeof schema.minimum === 'number' && value < schema.minimum) errors.push(`${at}: below ${schema.minimum}: ${value}`);
  } else if (type === 'boolean') {
    if (typeof value !== 'boolean') return [`${at}: expected boolean, got ${typeof value}`];
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) errors.push(`${at}: ${JSON.stringify(value)} is not one of ${JSON.stringify(schema.enum)}`);
  return errors;
}

// ---- CLI ------------------------------------------------------------------------------------------------------------

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 2) {
    const k = argv[i];
    if (!['--openapi', '--mobile', '--summary'].includes(k) || argv[i + 1] === undefined) {
      throw new Error(`usage: --openapi <document.json> [--mobile <rab-mobile/lib>] [--summary <out.md>] (bad argument ${k})`);
    }
    args[k.slice(2)] = path.resolve(argv[i + 1]);
  }
  if (!args.openapi) throw new Error('usage: --openapi <document.json> [--mobile <rab-mobile/lib>] [--summary <out.md>]');
  return args;
}

// 77 literal-path calls on 2027-01-02. Fewer means the scanner stopped seeing calls (or the app dropped some): raise or
// lower this with the app, never to silence a scanner regression.
const MINIMUM_MOBILE_CALLS = 75;

function main() {
  let args;
  let doc;
  try {
    args = parseArgs(process.argv.slice(2));
    doc = JSON.parse(fs.readFileSync(args.openapi, 'utf8'));
    if (!doc || !/^3\./.test(String(doc.openapi)) || typeof doc.paths !== 'object') throw new Error(`${args.openapi} is not an OpenAPI 3 document`);
  } catch (e) {
    process.stderr.write(`staff-app-contract: ${e.message}\n`);
    return 2;
  }
  const { problems, notes } = staticProblems(doc);
  let calls = [];
  if (args.mobile) {
    calls = scanMobileCalls(args.mobile);
    problems.push(...mobileCallProblems(doc, calls, { minimumCalls: MINIMUM_MOBILE_CALLS }));
  }
  const lines = [
    '## Staff app contract (static)',
    '',
    `${Object.keys(CONTRACT_RESPONSES).length} contract endpoints checked against the document` +
      (args.mobile ? `; ${calls.length} Flutter API calls checked against its routes.` : '.'),
    '',
    problems.length ? `**${problems.length} problem(s):**` : 'No problem.',
    ...problems.map((p) => `- ${p}`),
    ...(notes.length ? ['', `<details><summary>${notes.length} note(s), not failures</summary>`, '', ...notes.map((n) => `- ${n}`), '', '</details>'] : []),
    '',
  ];
  if (args.summary) fs.writeFileSync(args.summary, lines.join('\n'));
  process.stdout.write(lines.join('\n'));
  return problems.length ? 1 : 0;
}

if (require.main === module) process.exitCode = main();

module.exports = {
  CONTRACT_COMPONENTS,
  CONTRACT_RESPONSES,
  UNTYPED_IN_DOCUMENT,
  KNOWN_CALL_MISMATCHES,
  INTERPOLATED_ACTIONS,
  MINIMUM_MOBILE_CALLS,
  appTargetOf,
  matchScore,
  compatibility,
  staticProblems,
  scanMobileCalls,
  normaliseAppPath,
  mobileCallProblems,
  violations,
  parseArgs,
};
