// Local stand-in for Cloudflare running the edge Worker (BUG-001), for the live e2e (packages/rab-e2e-testing/live/run-live.sh
// `single` stack). It runs the REAL src/worker.mjs handler; only the platform around it is emulated:
//   - ASSETS: the built web app directory, with the same single-page-application fallback Cloudflare applies, and the
//     build's `_headers` rules applied the way Cloudflare applies them (static-headers.mjs; the file itself is not served);
//   - CF-Connecting-IP: the socket's peer address (any client-sent CF-Connecting-IP is dropped first, as Cloudflare does).
// Never used in production. Loopback only.
//
//   node packages/rab-edge/dev/serve-local.mjs --port 5175 --assets <dist dir> --api http://127.0.0.1:3997
// and PROXY_SECRET in the environment (never on the command line, so it stays out of process listings).
import { createServer } from 'node:http';
import { createReadStream, existsSync, readFileSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { parseArgs } from 'node:util';

import { handleRequest } from '../src/worker.mjs';
import { applyHeaderRules, CLOUDFLARE_DEFAULT_CACHE_CONTROL, parseHeadersFile } from './static-headers.mjs';

const { values } = parseArgs({
  options: {
    port: { type: 'string' },
    assets: { type: 'string' },
    api: { type: 'string' },
    host: { type: 'string', default: '127.0.0.1' },
  },
});
if (!values.port || !values.assets || !values.api) {
  console.error('usage: serve-local.mjs --port <port> --assets <dist dir> --api <http://127.0.0.1:port>');
  process.exit(2);
}
if (!process.env.PROXY_SECRET) {
  console.error('[edge-local] PROXY_SECRET is not set');
  process.exit(2);
}
const ROOT = resolve(values.assets);
const HEADERS_FILE = join(ROOT, '_headers');
const HEADER_RULES = existsSync(HEADERS_FILE) ? parseHeadersFile(readFileSync(HEADERS_FILE, 'utf8')) : [];

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json',
};

async function fileResponse(path) {
  const info = await stat(path).catch(() => null);
  if (!info || !info.isFile()) return null;
  return new Response(Readable.toWeb(createReadStream(path)), {
    status: 200,
    headers: { 'content-type': TYPES[extname(path).toLowerCase()] ?? 'application/octet-stream', 'content-length': String(info.size) },
  });
}

// Cloudflare's `not_found_handling: single-page-application`: an existing file is served; anything else gets index.html.
const ASSETS = {
  async fetch(request) {
    const { pathname } = new URL(request.url);
    let decoded;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      return new Response('Bad Request', { status: 400 });
    }
    const candidate = normalize(join(ROOT, decoded));
    if (candidate !== ROOT && !candidate.startsWith(ROOT + sep)) return new Response('Not Found', { status: 404 });
    const served = (candidate !== HEADERS_FILE ? await fileResponse(candidate) : null) ?? (await fileResponse(join(ROOT, 'index.html')));
    if (!served) return new Response('Not Found', { status: 404 });
    if (!request.headers.has('authorization')) served.headers.set('cache-control', CLOUDFLARE_DEFAULT_CACHE_CONTROL);
    applyHeaderRules(HEADER_RULES, pathname, served.headers);
    return served;
  },
};

const env = { ASSETS, API_ORIGIN: values.api, PROXY_SECRET: process.env.PROXY_SECRET };

const server = createServer(async (req, res) => {
  try {
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) {
      if (value === undefined || name === 'cf-connecting-ip') continue;
      for (const v of Array.isArray(value) ? value : [value]) headers.append(name, v);
    }
    const peer = (req.socket.remoteAddress ?? '').replace(/^::ffff:/, '');
    if (peer) headers.set('cf-connecting-ip', peer);
    const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
    const request = new Request(`http://${req.headers.host ?? `127.0.0.1:${values.port}`}${req.url}`, {
      method: req.method,
      headers,
      ...(hasBody ? { body: Readable.toWeb(req), duplex: 'half' } : {}),
    });
    const response = await handleRequest(request, env);
    const out = {};
    for (const [name, value] of response.headers) if (name !== 'set-cookie') out[name] = value;
    const cookies = response.headers.getSetCookie();
    if (cookies.length > 0) out['set-cookie'] = cookies;
    res.writeHead(response.status, response.statusText, out);
    if (!response.body || req.method === 'HEAD') {
      res.end();
      return;
    }
    // Chunk by chunk, flushed as it arrives (Server-Sent Events).
    for await (const chunk of response.body) res.write(chunk);
    res.end();
  } catch (error) {
    console.error('[edge-local] request failed:', error instanceof Error ? error.message : 'unknown error');
    if (!res.headersSent) res.writeHead(502, { 'cache-control': 'no-store' });
    res.end();
  }
});
server.listen(Number(values.port), values.host, () => {
  console.log(`[edge-local] serving ${ROOT} on http://${values.host}:${values.port}, /rest/v1 -> ${values.api}`);
});
