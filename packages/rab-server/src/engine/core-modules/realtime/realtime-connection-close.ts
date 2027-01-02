import type { IncomingHttpHeaders, ServerResponse } from 'node:http';

/** True when a request's `Connection` header carries the `close` option (RFC 9112 §9.6; a comma list, any case). */
export function requestAsksToClose(connection: IncomingHttpHeaders['connection']): boolean {
  return String(connection ?? '')
    .split(',')
    .some((option) => option.trim().toLowerCase() === 'close');
}

/**
 * H237 (D-2 realtime experiment, 1 Jan): about 200 stream reconnects during a Redis blip were answered with a bare `400`
 * (no body, no Retry-After) instead of `503 REALTIME_UNAVAILABLE` + `Retry-After: 5`.
 *
 * Root cause, transport-level, not the Redis error path: Nest's SseStream always writes `Connection: keep-alive` in its
 * `writeHead`, even for a request that sent `Connection: close`. Node then keeps the socket open after the stream ends,
 * but its HTTP parser has already closed the connection for that request, so the next request on the socket fails with
 * HPE_CLOSED_CONNECTION and Node answers it itself: `400 Bad Request`, empty, before any guard or filter runs. A client
 * (or proxy) that trusts the response's `keep-alive` and reuses the socket gets that 400. R1 makes every stream on an
 * instance end at once when its Redis link drops, so the reconnect wave meets those sockets: fresh sockets got the 503,
 * reused ones the 400.
 *
 * The fix does what RFC 9112 §9.6 requires of a server that receives `close`: the stream's response says
 * `Connection: close`, so Node ends the socket after the stream, and no further request can reach the closed parser.
 * Only the `Connection` entry handed to `writeHead` changes, and only for a request that asked to close; a request
 * without `close` (every browser, HTTP/2 through the edge, Caddy's pooled upstream requests) is untouched. Nothing is
 * let through: the refusals themselves (503 while the link is down, 429 at a cap) are unchanged.
 *
 * "Asked to close" is decided two ways, and either one is enough: `response.shouldKeepAlive === false`, which Node's own
 * HTTP parser sets before the handler runs (it also covers HTTP/1.0 without `Connection: keep-alive`, which is
 * non-persistent with no `Connection` header at all, RFC 9112 §9.3), and the request's `Connection` header carrying
 * `close`. Read before `writeHead`, because a `Connection: keep-alive` header passed to it sets `shouldKeepAlive` back to true.
 */
export function honourRequestConnectionClose(requestHeaders: IncomingHttpHeaders, response: ServerResponse | undefined): void {
  if (!response) return;
  if (response.shouldKeepAlive !== false && !requestAsksToClose(requestHeaders.connection)) return;
  const writeHead = response.writeHead;
  response.writeHead = function writeHeadHonouringClose(this: ServerResponse, ...args: unknown[]) {
    const headers = args[args.length - 1];
    if (headers && typeof headers === 'object' && !Array.isArray(headers)) {
      for (const name of Object.keys(headers)) if (name.toLowerCase() === 'connection') (headers as Record<string, unknown>)[name] = 'close';
    }
    return (writeHead as unknown as (...a: unknown[]) => ServerResponse).apply(this, args);
  } as unknown as ServerResponse['writeHead'];
}
