import type { Query, QueryClient, QueryKey } from '@tanstack/react-query';

import { ANY, isNeverCacheFirst } from './cache-policy';

/**
 * Owner prompt 2026-12-26 §4.2: normalised updates, like Apollo's cache (Twenty updates one record by `__typename` + `id`
 * and every cached list that holds it follows). Our API is REST, so the cache is not normalised; instead, after a
 * mutation the server answered with the saved record, `updateRecordInCache` writes that record into every cached list
 * and detail of its entity type that holds it, so the change shows everywhere at once without refetching every list.
 *
 * Rules:
 *  - Only the fields a cached copy already has are replaced (a list row keeps its own shape; nothing the list endpoint
 *    did not send is added to it).
 *  - A query whose data does not contain the record is left untouched (same reference, no re-render).
 *  - Never-cache-first queries (session, permission, money, attendance) are never written from the client; they are
 *    always asked from the server.
 *  - Every query of the entity type is then marked stale without refetching (`refetchType: 'none'`): what is on screen
 *    now is the server's own answer to the mutation, and the next time a screen opens it revalidates (a cheap 304 when
 *    unchanged). A create or an archive still invalidates normally: membership of a filtered, sorted, paged list is the
 *    server's decision.
 */
/** A record as the server returned it: any object with an `id`. */
export interface EntityRecord {
  id: string;
}

/** Which cached queries can hold a record of each entity type (key prefixes; `ANY` matches one segment). */
export const ENTITY_QUERY_KEYS = {
  /** Venues: the Venues page list, the shift forms' venue pickers, the dashboard, Up next and a venue's detail. */
  venue: [['venues'], ['venue'], ['dashboard', 'venues'], ['up-next', ANY, 'venues']],
} as const satisfies Record<string, readonly (readonly string[])[]>;

export type EntityType = keyof typeof ENTITY_QUERY_KEYS;

/** Deep enough for `{ pages: [{ data: [row] }] }` and a row inside a detail object; cached JSON is never deeper here. */
const MAX_DEPTH = 6;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && Object.getPrototypeOf(value) === Object.prototype;
}

/** `target` with the fields it already has taken from `record`; the same object when nothing changed. */
function mergeKnownFields(target: Record<string, unknown>, record: EntityRecord): Record<string, unknown> {
  const fields = record as unknown as Record<string, unknown>;
  let next: Record<string, unknown> | null = null;
  for (const field of Object.keys(target)) {
    // `undefined` is never a server value (JSON has none): it means the field was not sent, so it is left alone.
    if (!Object.hasOwn(fields, field) || fields[field] === undefined || Object.is(target[field], fields[field])) continue;
    next ??= { ...target };
    next[field] = fields[field];
  }
  return next ?? target;
}

/** `data` with every copy of `record` (matched by `id`) updated; the same reference when no copy changed. */
export function replaceRecord<T extends EntityRecord>(data: unknown, record: T, depth = 0): unknown {
  if (depth > MAX_DEPTH) return data;
  if (Array.isArray(data)) {
    let changed = false;
    const next = data.map((item) => {
      const updated = replaceRecord(item, record, depth + 1);
      if (updated !== item) changed = true;
      return updated;
    });
    return changed ? next : data;
  }
  if (!isPlainObject(data)) return data;
  if (data.id === record.id) return mergeKnownFields(data, record);
  let next: Record<string, unknown> | null = null;
  for (const [field, value] of Object.entries(data)) {
    const updated = replaceRecord(value, record, depth + 1);
    if (updated === value) continue;
    next ??= { ...data };
    next[field] = updated;
  }
  return next ?? data;
}

function keyMatches(pattern: readonly string[], key: QueryKey): boolean {
  return key.length >= pattern.length && pattern.every((segment, i) => segment === ANY || key[i] === segment);
}

/** True for a cached query that can hold records of `type`. */
export function holdsEntity(type: EntityType, query: Pick<Query, 'queryKey'>): boolean {
  return ENTITY_QUERY_KEYS[type].some((pattern) => keyMatches(pattern, query.queryKey));
}

/**
 * Writes `record` (the server's answer to a mutation) into every cached list and detail of `type` that holds it, then
 * marks them stale without refetching. Returns how many cached queries changed.
 */
export function updateRecordInCache<T extends EntityRecord>(qc: QueryClient, type: EntityType, record: T): number {
  let changed = 0;
  const predicate = (query: Query) => holdsEntity(type, query) && !isNeverCacheFirst(query.queryKey);
  for (const query of qc.getQueryCache().findAll({ predicate })) {
    const data = query.state.data;
    if (data === undefined) continue;
    const next = replaceRecord(data, record);
    if (next === data) continue;
    qc.setQueryData(query.queryKey, next);
    changed += 1;
  }
  void qc.invalidateQueries({ predicate, refetchType: 'none' });
  return changed;
}
