/**
 * R3 (REFERENCES.md, topic 2, (a)1): on shutdown, long-lived streams end in staggered batches instead of all at once.
 *
 * Before, `server.closeAllConnections()` ended every realtime stream on the instance in the same instant. Each client's
 * first retry is 0.5–1 s, so the whole fleet reconnected inside about half a second, and every one of those reconnects
 * then ran a reconcile re-fetch: a reconnect storm on every deploy. The pattern is a socket drainer (Phoenix closes its
 * sockets in batches within a fixed budget); this is our own code, not a copy of anyone's.
 *
 * The numbers:
 *  - `STREAM_CLOSE_BATCHES` = 10: the open streams are split into ten batches of ⌈N/10⌉, so the peak reconnect wave is a
 *    tenth of the fleet instead of all of it.
 *  - `STREAM_CLOSE_INTERVAL_MS` = 500: one batch every 500 ms, the first at once. 500 ms is the width of the clients'
 *    first-retry jitter window (0.5–1 s on web, Flutter and iPhone), so one batch's reconnects are spread over exactly
 *    the gap to the next batch: the waves tile into a roughly flat rate instead of ten spikes.
 *  - The whole drain takes (10 − 1) × 500 ms = 4.5 s. It runs inside the HTTP drain (`HTTP_SHUTDOWN_DRAIN_MS`, 15 s),
 *    which is inside the 35 s backstop and the 40 s `stop_grace_period`, so it never makes a shutdown slower than the
 *    worst case it already had. A shorter budget (tests) shrinks the interval so the last batch still fits; no budget at all closes everything at once.
 *
 * Fail closed: if a closer throws, every stream still open is closed at once (each attempt on its own, so one bad
 * closer cannot keep the others open) and the error is re-thrown for the caller to log. Whatever is left after the last
 * batch is the caller's to close (`closeAllConnections()`).
 */

export const STREAM_CLOSE_BATCHES = 10;
export const STREAM_CLOSE_INTERVAL_MS = 500;

/** Ends one open stream. Called at most once per stream by the drainer. */
export type StreamCloser = () => void;

export interface StaggeredCloseOptions {
  /** The time the whole drain may take; the interval shrinks so the last batch starts within it. */
  budgetMs: number;
  batches?: number;
  intervalMs?: number;
  /** Tests inject a fake clock. */
  sleep?: (ms: number) => Promise<void>;
}

export interface StaggeredCloseResult {
  /** Streams open when the drain started. */
  open: number;
  /** Streams this drain closed (a stream that ended on its own in between is not counted). */
  closed: number;
  /** Batches that closed at least one stream. */
  batches: number;
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * `openStreams()` returns the closers of the streams open right now (it is read again before every batch, so a stream
 * that ended on its own is skipped and never closed twice). Resolves when the last batch has been closed.
 */
export async function closeStreamsInStaggeredBatches(openStreams: () => StreamCloser[], options: StaggeredCloseOptions): Promise<StaggeredCloseResult> {
  const batches = Math.max(1, Math.floor(options.batches ?? STREAM_CLOSE_BATCHES));
  const budgetMs = Math.max(0, options.budgetMs);
  const intervalMs = batches > 1 ? Math.min(options.intervalMs ?? STREAM_CLOSE_INTERVAL_MS, Math.floor(budgetMs / (batches - 1))) : 0;
  const sleep = options.sleep ?? defaultSleep;
  const closedAlready = new Set<StreamCloser>();
  const stillOpen = (): StreamCloser[] => openStreams().filter((close) => !closedAlready.has(close));

  const open = stillOpen().length;
  const result: StaggeredCloseResult = { open, closed: 0, batches: 0 };
  if (open === 0) return result;
  const batchSize = Math.ceil(open / batches);

  try {
    for (let batch = 0; batch < batches; batch++) {
      if (batch > 0 && intervalMs > 0) await sleep(intervalMs);
      const due = stillOpen().slice(0, batchSize);
      if (!due.length) break;
      for (const close of due) {
        closedAlready.add(close);
        close();
        result.closed++;
      }
      result.batches++;
      if (!stillOpen().length) break; // nothing left: no idle wait for the remaining ticks
    }
    return result;
  } catch (error) {
    // Fail closed: nothing stays open because one closer (or the clock) failed.
    for (const close of stillOpen()) {
      closedAlready.add(close);
      try {
        close();
      } catch {
        // The caller's closeAllConnections() still ends this one at the socket.
      }
    }
    throw error;
  }
}
