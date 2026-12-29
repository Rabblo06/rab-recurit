// Unit tests for the edge Worker (BUG-001). Run: node --test packages/rab-edge/
// No network: the API origin is a stub fetch that records what it was sent.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { handleRequest, parseApiOrigin, PROXY_SECRET_HEADER } from '../src/worker.mjs';

const SECRET = 'a'.repeat(32) + '-edge-test-secret';
const ENV_BASE = { API_ORIGIN: 'https://api.example.test', PROXY_SECRET: SECRET };

function harness(respond = () => new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } })) {
  const calls = [];
  const assets = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return respond(url, init);
  };
  const env = {
    ...ENV_BASE,
    ASSETS: {
      fetch: async (request) => {
        assets.push(request.url);
        return new Response('<!doctype html><title>app</title>', { status: 200, headers: { 'content-type': 'text/html' } });
      },
    },
  };
  return { calls, assets, fetchImpl, env };
}

const req = (path, init = {}) => new Request(`https://issac.crewflow.example${path}`, init);

test('only /rest/v1/* reaches the API; the rest of the site is static assets', async () => {
  const h = harness();
  for (const path of ['/', '/login', '/settings/profile?tab=1', '/assets/index-abc.js', '/restaurant', '/rest-v1/x']) {
    const res = await handleRequest(req(path), h.env, h.fetchImpl);
    assert.equal(res.status, 200, path);
  }
  assert.equal(h.calls.length, 0, 'no static path is forwarded');
  assert.equal(h.assets.length, 6);

  await handleRequest(req('/rest/v1/auth/session?x=1'), h.env, h.fetchImpl);
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].url, 'https://api.example.test/rest/v1/auth/session?x=1');
});

test('other /rest/* paths are refused with 404 and never forwarded or served as the SPA', async () => {
  const h = harness();
  for (const path of ['/rest', '/rest/', '/rest/v2/auth/session', '/rest/admin']) {
    const res = await handleRequest(req(path), h.env, h.fetchImpl);
    assert.equal(res.status, 404, path);
    assert.equal(res.headers.get('cache-control'), 'no-store', path);
  }
  assert.equal(h.calls.length, 0);
  assert.equal(h.assets.length, 0);
});

test('browser-sent forwarding and secret headers are stripped, then the edge sets its own', async () => {
  const h = harness();
  await handleRequest(
    req('/rest/v1/auth/refresh', {
      method: 'POST',
      headers: {
        'x-forwarded-host': 'victim.crewflow.example',
        'x-forwarded-for': '203.0.113.66',
        'x-forwarded-proto': 'http',
        'x-forwarded-port': '1',
        'x-forwarded-prefix': '/evil',
        forwarded: 'for=203.0.113.66;host=victim.crewflow.example',
        'x-real-ip': '203.0.113.66',
        [PROXY_SECRET_HEADER]: 'guessed-secret',
        'cf-connecting-ip': '198.51.100.7',
        origin: 'https://issac.crewflow.example',
        cookie: '__Host-crewflow_session=s; __Host-crewflow_refresh=r',
        'content-type': 'application/json',
      },
      body: '{}',
    }),
    h.env,
    h.fetchImpl,
  );
  const sent = h.calls[0].init.headers;
  assert.equal(sent.get('x-forwarded-host'), 'issac.crewflow.example');
  assert.equal(sent.get('x-forwarded-for'), '198.51.100.7');
  assert.equal(sent.get('x-forwarded-proto'), 'https');
  assert.equal(sent.get(PROXY_SECRET_HEADER), SECRET);
  assert.equal(sent.get('x-forwarded-port'), null);
  assert.equal(sent.get('x-forwarded-prefix'), null);
  assert.equal(sent.get('forwarded'), null);
  assert.equal(sent.get('x-real-ip'), null);
  // Everything else passes through unchanged.
  assert.equal(sent.get('origin'), 'https://issac.crewflow.example');
  assert.equal(sent.get('cookie'), '__Host-crewflow_session=s; __Host-crewflow_refresh=r');
  assert.equal(sent.get('content-type'), 'application/json');
});

test('no CF-Connecting-IP means no X-Forwarded-For at all (never a client-chosen one)', async () => {
  const h = harness();
  await handleRequest(req('/rest/v1/x', { headers: { 'x-forwarded-for': '203.0.113.66' } }), h.env, h.fetchImpl);
  assert.equal(h.calls[0].init.headers.get('x-forwarded-for'), null);
  assert.equal(h.calls[0].init.headers.get(PROXY_SECRET_HEADER), SECRET);
});

test('method, query and body pass through unchanged; redirects are not followed', async () => {
  const h = harness();
  const body = JSON.stringify({ email: 'a@example.test' });
  await handleRequest(req('/rest/v1/auth/login?next=%2F', { method: 'PATCH', body, headers: { 'content-type': 'application/json' } }), h.env, h.fetchImpl);
  const { url, init } = h.calls[0];
  assert.equal(url, 'https://api.example.test/rest/v1/auth/login?next=%2F');
  assert.equal(init.method, 'PATCH');
  assert.equal(init.redirect, 'manual');
  assert.equal(await new Response(init.body).text(), body);

  const h2 = harness();
  await handleRequest(req('/rest/v1/x', { method: 'GET' }), h2.env, h2.fetchImpl);
  assert.equal(h2.calls[0].init.body, undefined);
});

test('every response header comes back, Set-Cookie included (one per cookie); no Cache-Control from the API means no-store', async () => {
  const h = harness(() => {
    const headers = new Headers({ 'content-type': 'application/json', 'x-request-id': 'r1' });
    headers.append('set-cookie', '__Host-crewflow_session=s; Path=/; Secure; HttpOnly; SameSite=Lax');
    headers.append('set-cookie', '__Host-crewflow_refresh=r; Path=/; Secure; HttpOnly; SameSite=Lax');
    return new Response('{}', { status: 201, headers });
  });
  const res = await handleRequest(req('/rest/v1/auth/login', { method: 'POST', body: '{}' }), h.env, h.fetchImpl);
  assert.equal(res.status, 201);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(res.headers.get('x-request-id'), 'r1');
  assert.deepEqual(res.headers.getSetCookie(), [
    '__Host-crewflow_session=s; Path=/; Secure; HttpOnly; SameSite=Lax',
    '__Host-crewflow_refresh=r; Path=/; Secure; HttpOnly; SameSite=Lax',
  ]);
});

test("L4/H24: the API's private, no-cache (with its ETag) and no-store pass through unchanged", async () => {
  for (const value of ['private, no-cache', 'no-store', 'private, no-cache, no-transform']) {
    const h = harness(() => new Response('{"rows":[]}', { status: 200, headers: { 'content-type': 'application/json', 'cache-control': value, etag: 'W/"abc"' } }));
    const res = await handleRequest(req('/rest/v1/shifts'), h.env, h.fetchImpl);
    assert.equal(res.headers.get('cache-control'), value);
    assert.equal(res.headers.get('etag'), 'W/"abc"');
  }
});

test('H24: anything more cacheable than private, no-cache leaves the edge as no-store', async () => {
  for (const value of ['public, max-age=31536000, immutable', 'private, max-age=3600', 'no-cache', 'max-age=0', 'private, no-cache, max-age=60']) {
    const h = harness(() => new Response('{}', { status: 200, headers: { 'cache-control': value } }));
    const res = await handleRequest(req('/rest/v1/shifts'), h.env, h.fetchImpl);
    assert.equal(res.headers.get('cache-control'), 'no-store', value);
  }
});

test('L4/H24: a 304 revalidation passes through with the API headers and If-None-Match reaches the API', async () => {
  const h = harness(() => new Response(null, { status: 304, headers: { 'cache-control': 'private, no-cache', etag: 'W/"abc"' } }));
  const res = await handleRequest(req('/rest/v1/shifts', { headers: { 'if-none-match': 'W/"abc"' } }), h.env, h.fetchImpl);
  assert.equal(res.status, 304);
  assert.equal(res.headers.get('cache-control'), 'private, no-cache');
  assert.equal(res.headers.get('etag'), 'W/"abc"');
  assert.equal(h.calls[0].init.headers.get('if-none-match'), 'W/"abc"');
});

test('H24: a response that sets a cookie is never private, no-cache: it leaves as no-store', async () => {
  const h = harness(() => {
    const headers = new Headers({ 'content-type': 'application/json', 'cache-control': 'private, no-cache' });
    headers.append('set-cookie', '__Host-crewflow_session=s; Path=/; Secure; HttpOnly; SameSite=Lax');
    return new Response('{}', { status: 200, headers });
  });
  const res = await handleRequest(req('/rest/v1/dashboard/summary'), h.env, h.fetchImpl);
  assert.equal(res.headers.getSetCookie().length, 1);
  assert.equal(res.headers.get('cache-control'), 'no-store');
});

test('H24: an error answer is no-store even if the API said private, no-cache', async () => {
  for (const status of [400, 401, 403, 404, 429, 500]) {
    const h = harness(() => new Response('{}', { status, headers: { 'cache-control': 'private, no-cache' } }));
    const res = await handleRequest(req('/rest/v1/shifts'), h.env, h.fetchImpl);
    assert.equal(res.headers.get('cache-control'), 'no-store', String(status));
  }
});

test('an API response without Cache-Control gets no-store (errors and empty bodies too)', async () => {
  for (const status of [200, 204, 401, 404, 500]) {
    const h = harness(() => new Response(status === 204 ? null : '{}', { status }));
    const res = await handleRequest(req('/rest/v1/auth/me'), h.env, h.fetchImpl);
    assert.equal(res.status, status);
    assert.equal(res.headers.get('cache-control'), 'no-store', String(status));
  }
});

test('a redirect from the API is handed to the browser as-is, not followed by the edge', async () => {
  const h = harness(() => new Response(null, { status: 302, headers: { location: 'https://idp.example.test/authorize?x=1' } }));
  const res = await handleRequest(req('/rest/v1/auth/oauth/google/start'), h.env, h.fetchImpl);
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), 'https://idp.example.test/authorize?x=1');
  assert.equal(res.headers.get('cache-control'), 'no-store');
});

test('Server-Sent Events are streamed chunk by chunk, not buffered', async () => {
  let push;
  let close;
  const upstreamBody = new ReadableStream({
    start(controller) {
      push = (text) => controller.enqueue(new TextEncoder().encode(text));
      close = () => controller.close();
    },
  });
  const h = harness(() => new Response(upstreamBody, { status: 200, headers: { 'content-type': 'text/event-stream' } }));
  const res = await handleRequest(req('/rest/v1/realtime/stream'), h.env, h.fetchImpl);
  assert.equal(res.headers.get('content-type'), 'text/event-stream');
  assert.equal(res.headers.get('cache-control'), 'no-store');

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  push('data: one\n\n');
  const first = await reader.read();
  assert.equal(decoder.decode(first.value), 'data: one\n\n', 'the first event arrives before the stream ends');
  push('data: two\n\n');
  const second = await reader.read();
  assert.equal(decoder.decode(second.value), 'data: two\n\n');
  close();
  assert.equal((await reader.read()).done, true);
});

test('the request body is streamed to the API, not read into memory first', async () => {
  const h = harness();
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('chunk'));
      controller.close();
    },
  });
  await handleRequest(req('/rest/v1/files', { method: 'POST', body, duplex: 'half' }), h.env, h.fetchImpl);
  assert.ok(h.calls[0].init.body instanceof ReadableStream);
  assert.equal(h.calls[0].init.duplex, 'half');
});

test('fails closed (502, nothing forwarded) without a valid API origin or secret', async () => {
  for (const env of [
    { API_ORIGIN: undefined, PROXY_SECRET: SECRET },
    { API_ORIGIN: 'https://api.example.test', PROXY_SECRET: undefined },
    { API_ORIGIN: 'https://api.example.test', PROXY_SECRET: 'short' },
    { API_ORIGIN: 'http://api.example.test', PROXY_SECRET: SECRET },
    { API_ORIGIN: 'https://api.example.test/rest', PROXY_SECRET: SECRET },
    { API_ORIGIN: 'not a url', PROXY_SECRET: SECRET },
  ]) {
    const h = harness();
    const res = await handleRequest(req('/rest/v1/auth/session'), { ...h.env, ...env }, h.fetchImpl);
    assert.equal(res.status, 502, JSON.stringify(env.API_ORIGIN));
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(h.calls.length, 0);
  }
});

test('an unreachable API is a 502 with no-store, not an exception', async () => {
  const h = harness(() => {
    throw new TypeError('connect ECONNREFUSED');
  });
  const res = await handleRequest(req('/rest/v1/x'), h.env, h.fetchImpl);
  assert.equal(res.status, 502);
  assert.equal(res.headers.get('cache-control'), 'no-store');
});

test('parseApiOrigin accepts https origins and loopback http only', () => {
  assert.equal(parseApiOrigin('https://api.example.test'), 'https://api.example.test');
  assert.equal(parseApiOrigin('https://api.example.test/'), 'https://api.example.test');
  assert.equal(parseApiOrigin('http://127.0.0.1:3997'), 'http://127.0.0.1:3997');
  assert.equal(parseApiOrigin('http://localhost:3000'), 'http://localhost:3000');
  assert.equal(parseApiOrigin('http://api.example.test'), null);
  assert.equal(parseApiOrigin('https://user:pw@api.example.test'), null);
  assert.equal(parseApiOrigin('https://api.example.test?x=1'), null);
  assert.equal(parseApiOrigin('ftp://api.example.test'), null);
  assert.equal(parseApiOrigin(''), null);
});
