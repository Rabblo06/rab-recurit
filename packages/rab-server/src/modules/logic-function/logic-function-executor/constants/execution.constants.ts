/**
 * be-exec bounds for running a logic function (Test tab and AI tool calls). Server-side; the client never sets them.
 *
 * Wall time: a function declares 1..900 s (validated on save by the logic-function core). The server runs it for at most
 * `LOGIC_FUNCTION_SERVER_MAX_WALL_MS`, whatever it declares: a run holds an API request (Test) or a Worker turn step (chat)
 * and one short read transaction per lookup, so a 900 s in-process run is refused by design. Raising this cap is an owner
 * decision (plan-docs/apps-be-exec-PLAN.md, open question 3).
 */
export const LOGIC_FUNCTION_SERVER_MAX_WALL_MS = 30_000;
export const LOGIC_FUNCTION_TIMEOUT_MIN_SECONDS = 1;
export const LOGIC_FUNCTION_TIMEOUT_MAX_SECONDS = 900;

/** Per-actor and per-organisation runs in flight at once (Redis lease sets, across every API and Worker process). */
export const LOGIC_FUNCTION_CONCURRENCY = { perActor: 2, perOrganisation: 5 } as const;
/** A lease outlives the longest possible run by this margin, then expires by itself (a crashed process frees its slot). */
export const LOGIC_FUNCTION_LEASE_MARGIN_MS = 5_000;
export const LOGIC_FUNCTION_LEASE_TTL_MS = LOGIC_FUNCTION_SERVER_MAX_WALL_MS + LOGIC_FUNCTION_LEASE_MARGIN_MS;

/** The action key of the shared EXPENSIVE token buckets (10 / user / min, 30 / organisation / min). */
export const LOGIC_FUNCTION_RATE_ACTION = 'logic-function-run';

/** Input bounds checked before the runner sees anything (the runner re-checks its own limits). */
export const LOGIC_FUNCTION_MAX_INPUT_BYTES = 8_192;
export const LOGIC_FUNCTION_MAX_INPUT_DEPTH = 8;
/** The runner's HARD ceiling (16 000), so a saved function the editor accepted is never refused for size at run time. */
export const LOGIC_FUNCTION_MAX_SOURCE_BYTES = 16_000;
/** Bytes of one run's JSON output returned to a client or the model. */
export const LOGIC_FUNCTION_MAX_OUTPUT_BYTES = 16_384;

/** Rows one lookup may return to a function (a guided `limit` is 1..this). */
export const LOGIC_FUNCTION_LOOKUP_MAX_ROWS = 25;
/** Longest date range a lookup accepts, in organisation-local days (each backing tool may allow less). */
export const LOGIC_FUNCTION_LOOKUP_MAX_DAYS = 31;
/** Longest name filter (matched in memory against declared text fields, never a query). */
export const LOGIC_FUNCTION_NAME_FILTER_MAX_CHARS = 80;
