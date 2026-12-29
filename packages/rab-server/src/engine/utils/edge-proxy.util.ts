import { createHash, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';

/**
 * BUG-001 (owner decision 2026-12-19, option c; L1 (b): the single app address now, workspace hosts with BUG-002): the
 * web app and the API share one address. The
 * Cloudflare edge Worker (packages/rab-edge) serves the static web app and forwards only `/rest/v1/*` to this API's
 * origin. It strips every browser-sent `X-Forwarded-*` and `X-Crewflow-Proxy-Secret`, then adds
 *   X-Forwarded-Host        the host the browser addressed (the app address; `issac.<base>` once BUG-002 enables it),
 *   X-Forwarded-For         the browser's address (Cloudflare's CF-Connecting-IP),
 *   X-Crewflow-Proxy-Secret the Worker secret, equal to this API's CREWFLOW_EDGE_PROXY_SECRET.
 *
 * Trust rule (owner): those forwarded values are believed ONLY when the secret matches (constant time). IP trust
 * (TRUSTED_PROXY_CIDRS) is never enough here, because every Cloudflare Worker, anyone's, egresses from the same ranges.
 *   - no secret header                      → `direct`: forwarded host/IP ignored (existing rules for the IP; with a
 *                                              secret configured, neither Host nor X-Forwarded-Host can name a workspace)
 *   - a secret header, and it matches       → `proxied`: X-Forwarded-Host / first X-Forwarded-For entry are used
 *   - a secret header that does not match,
 *     a repeated one, or none configured    → `refused` (403): never silently downgraded to `direct`
 * The secret header is removed from the request once checked, so nothing later (logs, error reports) ever sees it.
 */
export const EDGE_PROXY_SECRET_HEADER = 'x-crewflow-proxy-secret';

export type EdgeProxyVerdict =
  | { kind: 'direct' }
  /** `host`: undefined when the Worker sent none, null when ambiguous (repeated / comma-joined). */
  | { kind: 'proxied'; host: string | undefined | null; clientIp: string | undefined }
  | { kind: 'refused' };

interface EdgeProxyRequest {
  headers: Record<string, string | string[] | undefined>;
}

const VERDICT = Symbol.for('crewflow.edgeProxyVerdict');
type WithVerdict = { [VERDICT]?: EdgeProxyVerdict };

const digest = (value: string): Buffer => createHash('sha256').update(value, 'utf8').digest();

/** Constant-time equality of two strings of any length (both hashed first, so the length does not leak either). */
export function secretsMatch(presented: string, expected: string): boolean {
  return timingSafeEqual(digest(presented), digest(expected));
}

function singleValue(value: string | string[] | undefined): string | undefined | null {
  if (value === undefined) return undefined;
  if (Array.isArray(value)) return value.length === 1 && !value[0]!.includes(',') ? value[0]!.trim() : null;
  return value.includes(',') ? null : value.trim();
}

/** The first X-Forwarded-For entry (the address the Worker wrote; hops after it may append), if it is an IP literal. */
function firstForwardedFor(value: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  const first = raw?.split(',')[0]?.trim();
  return first && first.length <= 45 && isIP(first) !== 0 ? first : undefined;
}

/** Pure decision for one request. `configuredSecret` empty/undefined means this API runs without the edge Worker. */
export function verifyEdgeProxy(req: EdgeProxyRequest, configuredSecret: string | undefined): EdgeProxyVerdict {
  const raw = req.headers[EDGE_PROXY_SECRET_HEADER];
  if (raw === undefined) return { kind: 'direct' };
  const presented = Array.isArray(raw) ? (raw.length === 1 ? raw[0] : undefined) : raw;
  if (!configuredSecret || typeof presented !== 'string' || presented.length === 0) return { kind: 'refused' };
  if (!secretsMatch(presented, configuredSecret)) return { kind: 'refused' };
  return { kind: 'proxied', host: singleValue(req.headers['x-forwarded-host']), clientIp: firstForwardedFor(req.headers['x-forwarded-for']) };
}

/** Decides once per request, records the verdict on the request and removes the secret header. Returns the verdict. */
export function applyEdgeProxy(req: EdgeProxyRequest, configuredSecret: string | undefined): EdgeProxyVerdict {
  const existing = (req as WithVerdict)[VERDICT];
  if (existing) return existing;
  const verdict = verifyEdgeProxy(req, configuredSecret);
  (req as WithVerdict)[VERDICT] = verdict;
  delete req.headers[EDGE_PROXY_SECRET_HEADER];
  return verdict;
}

/** The verdict `applyEdgeProxy` recorded for this request, if it ran (EdgeProxyMiddleware runs before every guard). */
export function edgeProxyVerdictOf(req: object): EdgeProxyVerdict | undefined {
  return (req as WithVerdict)[VERDICT];
}
