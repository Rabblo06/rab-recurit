// Phase D-2: the edge stand-in in front of the disposable API instances (loopback only), so the simulated clients see
// what a real edge (Caddy on DigitalOcean, behind Cloudflare) answers, not raw socket errors:
//   - an instance that refuses the connection (stopped, or its listener already closed by the R3 shutdown) is skipped
//     and the next one is tried; when none accepts, the client gets a 502 (Caddy's and Cloudflare's answer), which the
//     clients treat as a server-side 5xx, never as their own network failure;
//   - responses stream through unbuffered (text/event-stream); a clean end upstream is a clean end here; an upstream
//     reset after the headers resets the client socket too (R2 item 6 sees a reset, not a clean end);
//   - a client that goes away closes its upstream request (the API unregisters the stream);
//   - upstream connections are kept alive (Caddy's default), so a request can reach an instance that is draining and get
//     its 503 + Retry-After.
//
//   node rt-proxy.mjs --port 3490 --upstream 127.0.0.1:3491 [--upstream 127.0.0.1:3492]
// GET /__proxy/stats answers this process's own counters (never forwarded).
import http from 'node:http';

const args = process.argv.slice(2);
const port = Number(args[args.indexOf('--port') + 1]);
const upstreams = args.flatMap((a, i) => (a === '--upstream' ? [args[i + 1]] : [])).map((u) => {
  const [host, p] = u.split(':');
  if (!['127.0.0.1', 'localhost'].includes(host)) throw new Error(`refusing: upstream ${u} is not loopback`);
  return { host, port: Number(p), agent: new http.Agent({ keepAlive: true, maxSockets: 4096 }) };
});
if (!port || upstreams.length === 0) throw new Error('usage: rt-proxy.mjs --port <n> --upstream <host:port>...');

const stats = { requests: 0, proxied: {}, refused: 0, badGateway: 0, upstreamResets: 0, clientAborts: 0 };
let next = 0;

function attempt(req, res, body, tried) {
  if (tried >= upstreams.length) {
    stats.badGateway++;
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'text/plain', Connection: 'close' });
      res.end('bad gateway');
    }
    return;
  }
  const up = upstreams[next++ % upstreams.length];
  let responded = false;
  const upReq = http.request(
    { host: up.host, port: up.port, method: req.method, path: req.url, headers: { ...req.headers, host: `${up.host}:${up.port}` }, agent: up.agent },
    (upRes) => {
      responded = true;
      const key = `${up.port}:${upRes.statusCode}`;
      stats.proxied[key] = (stats.proxied[key] ?? 0) + 1;
      res.writeHead(upRes.statusCode ?? 502, upRes.headers);
      res.flushHeaders();
      upRes.on('data', (chunk) => res.write(chunk));
      upRes.on('end', () => res.end());
      upRes.on('aborted', () => {
        stats.upstreamResets++;
        res.destroy();
      });
      upRes.on('error', () => {
        stats.upstreamResets++;
        res.destroy();
      });
    },
  );
  upReq.on('error', (err) => {
    if (responded) return;
    // Refused or reset before any response: try the next instance (a kept-alive socket the instance just closed included).
    if (['ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'ECONNABORTED'].includes(err.code)) {
      stats.refused++;
      attempt(req, res, body, tried + 1);
      return;
    }
    stats.badGateway++;
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'text/plain', Connection: 'close' });
      res.end('bad gateway');
    } else res.destroy();
  });
  res.on('close', () => {
    if (!res.writableEnded) {
      stats.clientAborts++;
      upReq.destroy();
    }
  });
  if (body.length) upReq.write(body);
  upReq.end();
}

const server = http.createServer((req, res) => {
  if (req.url === '/__proxy/stats') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(stats));
    return;
  }
  stats.requests++;
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => attempt(req, res, Buffer.concat(chunks), 0));
});
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;
server.requestTimeout = 0;
server.listen(port, '127.0.0.1', () => console.log(`[rt-proxy] listening on 127.0.0.1:${port} -> ${upstreams.map((u) => u.port).join(', ')}`));
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => process.exit(0));
