import type { IncomingMessage, Server, ServerResponse } from 'node:http';

/**
 * XR-09 (Phase X2.5): on SIGTERM/SIGINT the API stops its HTTP listener FIRST, lets the requests already in flight finish,
 * and only then closes the Nest application (every provider's `onModuleDestroy`: the throttler and auth-cache Redis
 * clients, the BullMQ producers, the realtime subscriber), then the database pool.
 *
 * Why not `app.enableShutdownHooks()`: Nest 11 runs `onModuleDestroy` → `beforeApplicationShutdown` → `dispose()` (the
 * HTTP close) → `onApplicationShutdown`, in that order (`@nestjs/core` nest-application-context.js). So the Redis clients
 * quit while the listener still accepted requests, and every credential route answered 503 RATE_LIMIT_UNAVAILABLE from
 * the throttler (`rab-throttler.guard.ts`) for the whole stop window; the HTTP close then waited for open SSE streams.
 *
 * The order now:
 *   1. `server.close()`: no new connection is accepted (a client gets a connection refusal and retries another replica);
 *      Node also closes idle keep-alive sockets at once, and every response still to be sent says `Connection: close`.
 *   2. Wait, at most `drainMs`, until every response still in flight has finished. Server-sent-event streams
 *      (`text/event-stream`) are not waited for: the realtime gateway's stream never ends on its own, and an AI answer
 *      stream may outlast the drain; its client resumes from `Last-Event-ID` on another replica.
 *      R3: at the same time, from the first instant, the realtime streams end in staggered batches (`closeStreams`, the
 *      gateway registry's `drainStreams`: ⌈N/10⌉ streams every 500 ms, about 4.5 s in all, inside this same `drainMs`;
 *      `staggered-stream-close.ts` explains the numbers), so the clients do not all reconnect in the same half second.
 *      The drain ends when the non-stream responses have finished AND the staggered close is done, or at `drainMs`.
 *      Fail closed: if the staggered close throws it closes every remaining stream at once, and the drain stops
 *      waiting for it; with no `closeStreams` the streams are left to step 3, as before.
 *   3. `server.closeAllConnections()`: ends whatever is still open (an AI answer stream, a realtime stream the drain
 *      did not reach, any request still running at the deadline); their clients reconnect elsewhere.
 *   4. `app.close()`: Nest's own hooks, Redis/queue clients included, now that no request can reach them. Its HTTP close
 *      finds the server already closed and resolves at once.
 *   5. The signal is re-raised with no handler installed, exactly as Nest's shutdown hooks do, so the exit status is the
 *      same as before (128 + the signal number; tini is PID 1 in the image).
 * A 35 s backstop (HTTP_SHUTDOWN_HARD_EXIT_MS) exits 1 if steps 1-4 hang, before Docker's SIGKILL at 40 s.
 *
 * Crewflow-only fix: Twenty's server keeps Nest's default order.
 */

/** How long in-flight requests may take to finish after the listener stops: 15 s of the API's 40 s stop_grace_period. */
export const HTTP_SHUTDOWN_DRAIN_MS = 15_000;

/** `stop_grace_period` of the API service in every compose file: Docker sends SIGKILL after it. */
export const API_STOP_GRACE_PERIOD_MS = 40_000;

/**
 * Backstop (review of #168): if the whole shutdown (drain + `app.close()`) has not finished 35 s after the signal, the API
 * logs it and exits 1 on its own, so a hung `app.close()` ends with an explicit outcome 5 s before Docker's SIGKILL at 40 s.
 * The timer is unref'd: it never keeps the process alive by itself.
 */
export const HTTP_SHUTDOWN_HARD_EXIT_MS = 35_000;

const POLL_MS = 25;

/**
 * R3: the staggered stream close gets the drain minus this margin as its budget, so its last batch (and the clients'
 * `: reconnect` comment) is written before the drain's deadline rather than racing `closeAllConnections()`.
 */
export const STREAM_CLOSE_DEADLINE_MARGIN_MS = 1_000;
const SHUTDOWN_SIGNALS: readonly NodeJS.Signals[] = ['SIGTERM', 'SIGINT'];

/** The responses an `http.Server` is still writing. Install before the server accepts its first request. */
export interface InFlightResponses {
  pending(): ServerResponse[];
  /** From now on every response that has not sent its headers yet asks the client to close the connection. */
  beginClosing(): void;
}

function askToClose(response: ServerResponse): void {
  if (!response.headersSent) response.setHeader('connection', 'close');
}

/** The `content-type` in a `writeHead` headers argument (an object, a flat `[k, v, k, v]` array or `[[k, v]]`), if any. */
function contentTypeIn(headers: unknown): string | undefined {
  if (Array.isArray(headers)) {
    const pairs: unknown[][] = Array.isArray(headers[0]) ? (headers as unknown[][]) : [];
    if (!pairs.length) for (let i = 0; i + 1 < headers.length; i += 2) pairs.push([headers[i], headers[i + 1]]);
    const found = pairs.find(([name]) => String(name).toLowerCase() === 'content-type');
    return found ? String(found[1]) : undefined;
  }
  if (headers && typeof headers === 'object') {
    const found = Object.entries(headers).find(([name]) => name.toLowerCase() === 'content-type');
    return found ? String(found[1]) : undefined;
  }
  return undefined;
}

const startsEventStream = (contentType: unknown): boolean => String(contentType ?? '').toLowerCase().startsWith('text/event-stream');

/**
 * Responses that declared `text/event-stream`. `getHeader()` alone misses a stream whose headers went only through
 * `writeHead(status, headers)` (Nest's SseStream does exactly that): with no earlier `setHeader()` Node writes those
 * headers straight to the socket without storing them. So `writeHead` is observed too.
 */
const eventStreams = new WeakSet<ServerResponse>();

function observeWriteHead(response: ServerResponse): void {
  const writeHead = response.writeHead;
  response.writeHead = function observedWriteHead(this: ServerResponse, ...args: unknown[]) {
    if (startsEventStream(contentTypeIn(typeof args[1] === 'string' ? args[2] : args[1]))) eventStreams.add(this);
    return (writeHead as (...a: unknown[]) => ServerResponse).apply(this, args);
  } as unknown as ServerResponse['writeHead'];
}

export function trackInFlightResponses(server: Server): InFlightResponses {
  const inFlight = new Set<ServerResponse>();
  let closing = false;
  // prependListener: the application's own request handler (Express, registered when the server was created) must not
  // run first, or a response it answers synchronously would be written before it is tracked and observed.
  server.prependListener('request', (_request: IncomingMessage, response: ServerResponse) => {
    inFlight.add(response);
    observeWriteHead(response);
    response.once('close', () => inFlight.delete(response));
    // R3 (review of #480): a stream ended on purpose during the drain (the staggered close) already sent its headers, so
    // it cannot ask for `Connection: close`; its kept-alive socket would carry the client's reconnect back to this
    // draining instance (a 503 instead of the closed listener). End that socket once the response is finished: the final
    // `: reconnect` and the chunked terminator are already queued ahead of the FIN. Captured now: Node detaches
    // `response.socket` on 'finish' before this listener runs.
    const socket = response.socket;
    response.once('finish', () => {
      if (closing && isEventStream(response)) socket?.end();
    });
    // A request that still arrives on a kept-alive connection during the drain is served (Redis is still up) and its
    // response closes that connection, so the client's next request opens a new one and meets the closed listener.
    if (closing) askToClose(response);
  });
  return {
    pending: () => [...inFlight],
    beginClosing: () => {
      closing = true;
      inFlight.forEach(askToClose);
    },
  };
}

function isEventStream(response: ServerResponse): boolean {
  return eventStreams.has(response) || startsEventStream(response.getHeader('content-type'));
}

export interface HttpStopResult {
  /** True when every non-stream response finished inside `drainMs`. */
  drained: boolean;
  /** Responses still open when the connections were closed (streams plus any request past the deadline). */
  closedOpen: number;
  /** R3: how the staggered stream close went: not asked for, finished, still running at the deadline, or failed. */
  streams: 'none' | 'staggered' | 'deadline' | 'failed';
}

/**
 * R3: ends the open streams in staggered batches within `budgetMs`, and resolves when it is done. It must start its
 * work synchronously (the gateway refuses new streams from that moment). A rejection means it fell back to closing
 * every stream at once.
 */
export type ShutdownStreamCloser = (budgetMs: number) => Promise<unknown>;

/** Steps 1–3 above. Never throws: a server that is already closed just has nothing left to drain. */
export async function stopHttpListener(server: Server, inFlight: InFlightResponses, drainMs: number, closeStreams?: ShutdownStreamCloser): Promise<HttpStopResult> {
  inFlight.beginClosing();
  server.close();
  const deadline = Date.now() + drainMs;
  // An object, not a `let`: the closer's callbacks update it, and TypeScript must not narrow it at the loop.
  const staggered: { outcome: HttpStopResult['streams']; error?: unknown } = { outcome: closeStreams ? 'deadline' : 'none' };
  if (closeStreams) {
    let closing: Promise<unknown>;
    try {
      closing = closeStreams(Math.max(0, drainMs - STREAM_CLOSE_DEADLINE_MARGIN_MS));
    } catch (error) {
      closing = Promise.reject(error);
    }
    Promise.resolve(closing).then(
      () => {
        if (staggered.outcome === 'deadline') staggered.outcome = 'staggered';
      },
      (error: unknown) => {
        if (staggered.outcome === 'deadline') staggered.outcome = 'failed';
        staggered.error = error;
      },
    );
  }
  let drained = inFlight.pending().every(isEventStream);
  while ((!drained || staggered.outcome === 'deadline') && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    drained = inFlight.pending().every(isEventStream);
  }
  const closedOpen = inFlight.pending().length;
  const streams = staggered.outcome;
  server.closeAllConnections();
  if (streams === 'failed') {
    // eslint-disable-next-line no-console
    console.error('rab-server: staggered stream close failed, closed every stream at once:', staggered.error instanceof Error ? staggered.error.message : 'unknown error');
  }
  return { drained, closedOpen, streams };
}

export interface ShutdownApp {
  getHttpServer(): Server;
  close(): Promise<void>;
}

export interface HttpFirstShutdownOptions {
  drainMs?: number;
  /** The backstop above. Tests shorten it. */
  hardExitMs?: number;
  log?: (line: string) => void;
  /** Called with 1 when the shutdown itself fails. Defaults to `process.exit`. */
  exit?: (code: number) => void;
  /** Called after a clean shutdown. Defaults to re-raising the signal with no handler installed (Nest's behaviour). */
  reraise?: (signal: NodeJS.Signals) => void;
  /** False in tests that call `shutdown()` directly instead of sending a signal. */
  listen?: boolean;
  /** R3: ends the realtime streams in staggered batches during the drain (main.ts: the gateway registry's `drainStreams`). */
  closeStreams?: ShutdownStreamCloser;
}

export interface HttpFirstShutdown {
  shutdown(signal: NodeJS.Signals): Promise<void>;
}

/**
 * Replaces `app.enableShutdownHooks()`. Call it before `app.listen()` (the in-flight tracker must see every request) and
 * before releasing the boot signal guard, so there is no window with neither handler installed.
 */
export function installHttpFirstShutdown(app: ShutdownApp, options: HttpFirstShutdownOptions = {}): HttpFirstShutdown {
  const drainMs = options.drainMs ?? HTTP_SHUTDOWN_DRAIN_MS;
  const hardExitMs = options.hardExitMs ?? HTTP_SHUTDOWN_HARD_EXIT_MS;
  // eslint-disable-next-line no-console
  const log = options.log ?? ((line: string) => console.log(line));
  const exit = options.exit ?? ((code: number) => process.exit(code));
  const server = app.getHttpServer();
  const inFlight = trackInFlightResponses(server);
  let started: Promise<void> | undefined;

  const onSignal = (signal: NodeJS.Signals): void => void shutdown(signal);
  const removeListeners = (): void => {
    for (const signal of SHUTDOWN_SIGNALS) process.removeListener(signal, onSignal);
  };
  const reraise =
    options.reraise ??
    ((signal: NodeJS.Signals) => {
      removeListeners();
      process.kill(process.pid, signal);
    });

  function shutdown(signal: NodeJS.Signals): Promise<void> {
    // A second signal while the first shutdown runs is ignored, as Nest's own hooks do.
    started ??= (async () => {
      const backstop = setTimeout(() => {
        // eslint-disable-next-line no-console
        console.error(`rab-server shutdown did not finish within ${hardExitMs} ms: exiting`);
        exit(1);
      }, hardExitMs);
      backstop.unref();
      try {
        log(`rab-server received ${signal}: HTTP listener closed, draining in-flight requests (up to ${drainMs} ms)`);
        const { drained, closedOpen, streams } = await stopHttpListener(server, inFlight, drainMs, options.closeStreams);
        const streamNote = streams === 'none' ? '' : `; realtime streams: ${streams === 'staggered' ? 'closed in staggered batches' : streams === 'failed' ? 'closed at once (staggered close failed)' : `staggered close still running after ${drainMs} ms`}`;
        log(
          drained
            ? `rab-server: in-flight requests finished${streamNote}${closedOpen ? `; closed ${closedOpen} open stream(s)` : ''}; closing Redis, queue and database clients`
            : `rab-server: ${closedOpen} request(s) still open after ${drainMs} ms, closed${streamNote}; closing Redis, queue and database clients`,
        );
        await app.close();
        clearTimeout(backstop);
        reraise(signal);
      } catch (error) {
        clearTimeout(backstop);
        // eslint-disable-next-line no-console
        console.error('rab-server shutdown failed:', error instanceof Error ? error.message : 'unknown error');
        exit(1);
      }
    })();
    return started;
  }

  if (options.listen !== false) {
    for (const signal of SHUTDOWN_SIGNALS) process.on(signal, onSignal);
  }
  return { shutdown };
}
