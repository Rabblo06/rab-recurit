import type { OutgoingHttpHeaders, ServerResponse } from 'node:http';

/**
 * Owner decision H24 (23 Dec 2026, replaces WB3's `private, no-cache` split): "every API response", "every response that
 * sets a cookie" and "error pages" are `Cache-Control: no-store`. This process is only the API (it serves no web page and
 * no static file), so the rule here is the simplest one that cannot be escaped: EVERY response it writes, on any path,
 * with any status (2xx, 304, 401, 404, 429, 500, a CORS preflight, a body-parser refusal), with or without a cookie, is
 * `no-store`.
 *
 * Enforced when the status line is written, not when a handler runs: `enforceNoStore` wraps `res.writeHead` (which
 * Node also calls itself, through `_implicitHeader`, for `res.send` / `res.json` / `res.end`), so a value a handler,
 * an `@Header()`, a library or an exception filter set earlier is replaced, and a header object passed straight to
 * `writeHead` is corrected too. The ETag / 304 code (PR #439) is kept: an `If-None-Match` a client sends itself still
 * gets a 304, but a browser keeps no copy of a `no-store` answer, so the web app no longer revalidates (owner's choice).
 *
 * The web app's own files are served by the edge (Cloudflare static assets, `packages/rab-front/public/_headers`):
 * hashed files under /assets/ immutable, index.html `no-cache`, the sensitive page routes `no-store`.
 */
export const NO_STORE = 'no-store';

const ENFORCED = Symbol.for('crewflow.http-cache.no-store');

type Patched = ServerResponse & { [ENFORCED]?: true };

function correctHeaderArgument(headers: unknown): void {
  if (!headers || typeof headers !== 'object') return;
  if (Array.isArray(headers)) {
    // Node's nested form: [[name, value], ...].
    if (headers.length > 0 && Array.isArray(headers[0])) {
      for (const pair of headers as unknown[][]) {
        if (typeof pair[0] === 'string' && pair[0].toLowerCase() === 'cache-control') pair[1] = NO_STORE;
      }
      return;
    }
    // Node's flat form: [name, value, name, value, ...].
    for (let i = 0; i + 1 < headers.length; i += 2) {
      if (typeof headers[i] === 'string' && (headers[i] as string).toLowerCase() === 'cache-control') headers[i + 1] = NO_STORE;
    }
    return;
  }
  for (const name of Object.keys(headers)) {
    if (name.toLowerCase() === 'cache-control') (headers as OutgoingHttpHeaders)[name] = NO_STORE;
  }
}

/** Makes every response written on `res` carry `Cache-Control: no-store`, whatever was set before. Idempotent. */
export function enforceNoStore(res: ServerResponse): void {
  const response = res as Patched;
  if (response[ENFORCED]) return;
  response[ENFORCED] = true;
  if (!response.headersSent) response.setHeader('Cache-Control', NO_STORE);
  const writeHead = response.writeHead;
  response.writeHead = function writeHeadNoStore(this: ServerResponse, ...args: unknown[]) {
    if (!this.headersSent) this.setHeader('Cache-Control', NO_STORE);
    correctHeaderArgument(args[args.length - 1]);
    return (writeHead as unknown as (...a: unknown[]) => ServerResponse).apply(this, args);
  } as unknown as ServerResponse['writeHead'];
}
