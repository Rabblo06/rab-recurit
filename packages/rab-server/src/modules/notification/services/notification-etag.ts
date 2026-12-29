import { createHash } from 'node:crypto';

/**
 * Step 9 — the entity tag of a polled notification response.
 *
 * Built ONLY from server-side values: the environment, the verified session's organisation, workspace and user, the
 * endpoint (and variant), and the inbox revision read in the caller's own tenant transaction. Another user's tag, another
 * workspace's tag, or a tag from before any change to this inbox never matches. The tag reveals nothing: it is a
 * truncated SHA-256 over all of that, domain-separated so it can never collide with another endpoint's tag.
 */
export function notificationEtag(parts: {
  env: string;
  organisationId: string | null;
  workspaceId: string | null;
  userId: string;
  /** Admin Inspect: the real admin behind an inspected identity (empty for everyone else). */
  inspectedBy?: string;
  endpoint: 'unread-count' | 'list';
  revision: string;
}): string {
  const material = [
    'crewflow.notification-etag.v1',
    parts.env,
    parts.organisationId ?? 'none',
    parts.workspaceId ?? 'none',
    parts.userId,
    parts.inspectedBy ?? '',
    parts.endpoint,
    parts.revision,
  ].join('\u0000');
  return `"${createHash('sha256').update(material).digest('base64url').slice(0, 32)}"`;
}

/**
 * RFC 9110 §13.1.2 weak comparison for If-None-Match on a GET. `*` matches, as the RFC says (and as Express itself would
 * answer on the 200 path): a 304 carries no body, so it reveals nothing, and it is only ever reached after the guards for
 * the caller's own inbox. Anything malformed or oversized simply does not match.
 */
export function ifNoneMatchMatches(header: string | string[] | undefined, etag: string): boolean {
  if (!header) return false;
  const raw = Array.isArray(header) ? header.join(',') : header;
  if (raw.length > 2048) return false;
  return raw
    .split(',')
    .map((t) => t.trim())
    .map((t) => (t.startsWith('W/') ? t.slice(2) : t))
    .some((t) => t === etag || t === '*');
}
