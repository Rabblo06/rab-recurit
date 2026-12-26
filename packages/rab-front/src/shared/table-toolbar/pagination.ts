import { api } from '../api';
import { MAX_PAGE_SIZE } from './pageSize';

export { LIST_PAGE_SIZE, MAX_PAGE_SIZE } from './pageSize';

/** A walk that would need more pages than this (40 000 rows) fails loudly instead of truncating or running forever. */
export const MAX_WALK_PAGES = 200;

export class ListTooLargeError extends Error {
  constructor(url: string) {
    super(`The list at ${url} is too large to load completely.`);
    this.name = 'ListTooLargeError';
  }
}

/**
 * A page that is not a list (`{}`, `null`, an HTML error page served with 200) or a walk that saw the same row twice
 * (the list changed between pages). Either way the rows in hand are not the list, so the read fails and the screen
 * shows its error and Retry (the next poll retries too), never an empty or partial list.
 */
export class ListUnreadableError extends Error {
  constructor(url: string, reason: 'not-a-list' | 'changed-while-paging') {
    super(
      reason === 'not-a-list'
        ? `The list at ${url} came back in an unexpected shape.`
        : `The list at ${url} changed while it was loading.`,
    );
    this.name = 'ListUnreadableError';
  }
}

/**
 * Every row of an offset-paged list endpoint (`{ data, total }`), fetched in pages of 200 so nothing is silently
 * truncated. Stops at the first short page, once `total` rows are in hand, or when the server says `hasMore: false`.
 * `total` may be on page 1 only (`null` afterwards, owner decision 60), so a later page never stops the walk by itself.
 * A bare-array answer (an endpoint that does not page) is returned as is. Fails closed: a body that is neither an array
 * nor `{ data: [] }`, or a row id seen on an earlier page, rejects the whole read (`ListUnreadableError`). A short page
 * while fewer than `total` rows are in hand is accepted (rows deleted mid-walk), so a busy list does not flap. Rows
 * without a string or number `id` cannot be checked for repeats and are kept as before.
 */
export async function fetchAllPages<T>(url: string, params: Record<string, unknown> = {}): Promise<T[]> {
  const rows: T[] = [];
  const seen = new Set<string | number>();
  for (let page = 1; page <= MAX_WALK_PAGES; page++) {
    const { data } = await api.get<unknown>(url, { params: { ...params, page, limit: MAX_PAGE_SIZE } });
    if (Array.isArray(data)) return rows.concat(data as T[]);
    const body = data as { data?: unknown; total?: unknown; hasMore?: unknown } | null;
    if (!body || typeof body !== 'object' || !Array.isArray(body.data)) throw new ListUnreadableError(url, 'not-a-list');
    const batch = body.data as T[];
    for (const row of batch) {
      const id = (row as { id?: unknown } | null)?.id;
      if (typeof id !== 'string' && typeof id !== 'number') continue;
      if (seen.has(id)) throw new ListUnreadableError(url, 'changed-while-paging');
      seen.add(id);
    }
    rows.push(...batch);
    const total = typeof body.total === 'number' ? body.total : undefined;
    if (batch.length < MAX_PAGE_SIZE || body.hasMore === false || (total !== undefined && rows.length >= total)) return rows;
  }
  throw new ListTooLargeError(url);
}
