// Crewflow edge Worker (BUG-001, owner decision option (c)): one address for the web app and its API.
//
// The app address is served by this one Cloudflare Worker (owner decision L1 (b): the single app address now; workspace
// addresses, <workspace>.<base>, are added with BUG-002 once production allows workspace-origin trust and host routing):
//   /rest/v1/*   proxied, unbuffered, to the API origin (OpenShip), so the session cookies the API sets are
//                first-party, host-only cookies on the address the browser is showing.
//   /rest/*      anything else under /rest is refused (404) instead of falling through to the SPA.
//   everything   else is the static web app (the ASSETS binding, single-page-application fallback).
//
// Header contract with the API (EdgeProxyMiddleware, packages/rab-server/src/engine/utils/edge-proxy.util.ts):
//   - every incoming X-Forwarded-*, Forwarded, X-Real-IP and X-Crewflow-Proxy-Secret header is dropped first, so a
//     client can never smuggle its own value through the edge;
//   - X-Forwarded-Host  = the host the browser asked for;
//   - X-Forwarded-For   = CF-Connecting-IP (the client IP Cloudflare saw), nothing else;
//   - X-Forwarded-Proto = the scheme the browser used (https on Cloudflare; informational, the API does not rely on it);
//   - X-Crewflow-Proxy-Secret = the PROXY_SECRET Worker secret. The API trusts the forwarded host/IP only when this
//     matches its CREWFLOW_EDGE_PROXY_SECRET (constant-time) and refuses a request that presents a wrong one.
// Method, query, body and every other header (Cookie, Origin, Authorization, If-None-Match, ...) pass through unchanged;
// every response header passes back unchanged (Set-Cookie included). Cache-Control (owner decisions L4 and H24, 23 Dec
// 2026): the API's own `private, no-cache` (with its ETag, so a 304 revalidation keeps working) or `no-store` passes
// through; the edge writes `no-store` instead when the answer sets a cookie, is an error (400 and above), carries no
// Cache-Control, or carries any other value. So a cookie never leaves with `private, no-cache`, and nothing more
// cacheable than `private, no-cache` ever leaves (the API enforces the same: two layers). The edge's own refusals
// (404, 502) are always no-store. Bodies are streamed in both directions, so Server-Sent Events arrive chunk by chunk.
//
// Static files (everything outside /rest) never run this code: Cloudflare serves them from the ASSETS directory and
// applies packages/rab-front/public/_headers (hashed /assets/* immutable, index.html and the SPA routes no-cache, the
// sign-in / settings / payroll / staff page routes no-store).
//
// Configuration (never in git): API_ORIGIN (a var, https://<api-host>) and PROXY_SECRET (`wrangler secret put`).
// Missing either fails closed: /rest/* answers 502 and nothing is forwarded.

export const API_PREFIX = '/rest/v1/';
export const PROXY_SECRET_HEADER = 'x-crewflow-proxy-secret';

const STRIPPED_REQUEST_HEADERS = ['forwarded', 'x-real-ip', PROXY_SECRET_HEADER];
// Hop-by-hop headers are connection-scoped (RFC 9110 §7.6.1); fetch() rejects or ignores them anyway.
const HOP_BY_HOP = ['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade', 'te', 'trailer'];

function isLoopbackHost(hostname) {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]' || hostname === '::1';
}

// The API origin must be an https origin with nothing after it (a path would silently re-root every call).
// http is accepted for a loopback host only, which is what the local e2e harness and the unit tests use.
export function parseApiOrigin(value) {
  if (typeof value !== 'string' || value.trim() === '') return null;
  let url;
  try {
    url = new URL(value.trim());
  } catch {
    return null;
  }
  if (url.username || url.password || url.search || url.hash) return null;
  if (url.pathname !== '/' && url.pathname !== '') return null;
  if (url.protocol === 'https:') return url.origin;
  if (url.protocol === 'http:' && isLoopbackHost(url.hostname)) return url.origin;
  return null;
}

function noStore(status, message) {
  return new Response(JSON.stringify({ statusCode: status, message }), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });
}

export function buildUpstreamHeaders(incoming, { host, proto, clientIp, secret }) {
  const headers = new Headers();
  for (const [name, value] of incoming) {
    const lower = name.toLowerCase();
    if (lower.startsWith('x-forwarded-')) continue;
    if (STRIPPED_REQUEST_HEADERS.includes(lower)) continue;
    if (HOP_BY_HOP.includes(lower)) continue;
    if (lower === 'host') continue;
    headers.append(name, value);
  }
  headers.set('x-forwarded-host', host);
  headers.set('x-forwarded-proto', proto);
  if (clientIp) headers.set('x-forwarded-for', clientIp);
  headers.set(PROXY_SECRET_HEADER, secret);
  return headers;
}

export function buildDownstreamHeaders(upstream, status = 200) {
  const headers = new Headers();
  for (const [name, value] of upstream) {
    const lower = name.toLowerCase();
    if (HOP_BY_HOP.includes(lower)) continue;
    if (lower === 'set-cookie') continue; // re-added below, one header per cookie
    headers.append(name, value);
  }
  const cookies = typeof upstream.getSetCookie === 'function' ? upstream.getSetCookie() : [];
  for (const cookie of cookies) headers.append('set-cookie', cookie);
  headers.set('cache-control', edgeCacheControl(upstream.get('cache-control'), { status, setsCookie: cookies.length > 0 }));
  return headers;
}

const PRIVATE_NO_CACHE_DIRECTIVES = ['private', 'no-cache', 'no-transform', 'must-revalidate'];

// H24: only `no-store` or `private, no-cache` (and its stricter event-stream variant) leave the edge; a cookie or an
// error is always no-store.
export function edgeCacheControl(value, { status, setsCookie }) {
  if (setsCookie || status >= 400 || !value) return 'no-store';
  const directives = value.toLowerCase().split(',').map((d) => d.trim()).filter(Boolean);
  const privateNoCache = directives.includes('private') && directives.includes('no-cache') && directives.every((d) => PRIVATE_NO_CACHE_DIRECTIVES.includes(d));
  return privateNoCache ? value : 'no-store';
}

export async function proxyToApi(request, env, fetchImpl = fetch) {
  const origin = parseApiOrigin(env.API_ORIGIN);
  const secret = typeof env.PROXY_SECRET === 'string' ? env.PROXY_SECRET : '';
  if (!origin || secret.length < 32) {
    return noStore(502, 'The API is not reachable through this address.');
  }
  const url = new URL(request.url);
  const target = new URL(url.pathname + url.search, origin);
  const headers = buildUpstreamHeaders(request.headers, {
    host: url.host,
    proto: url.protocol.replace(/:$/, ''),
    clientIp: request.headers.get('cf-connecting-ip'),
    secret,
  });
  const hasBody = request.method !== 'GET' && request.method !== 'HEAD';
  const init = {
    method: request.method,
    headers,
    redirect: 'manual',
  };
  if (hasBody && request.body) {
    init.body = request.body;
    init.duplex = 'half';
  }
  let upstream;
  try {
    upstream = await fetchImpl(target.toString(), init);
  } catch {
    return noStore(502, 'The API did not answer.');
  }
  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: buildDownstreamHeaders(upstream.headers, upstream.status),
  });
}

export async function handleRequest(request, env, fetchImpl = fetch) {
  const { pathname } = new URL(request.url);
  if (pathname.startsWith(API_PREFIX)) return proxyToApi(request, env, fetchImpl);
  if (pathname === '/rest' || pathname.startsWith('/rest/')) return noStore(404, 'Not Found');
  return env.ASSETS.fetch(request);
}

export default {
  fetch(request, env) {
    return handleRequest(request, env);
  },
};
