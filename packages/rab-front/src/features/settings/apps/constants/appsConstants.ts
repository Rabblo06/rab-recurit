/**
 * Settings → Apps constants: the route root and the display mirror of the server contract's limits and lookups. Every
 * rule is enforced again on the server, which is the authority.
 */
import type { LogicFunctionDatabaseEvent, LogicFunctionHttpMethod } from '../types/appsTypes';

export const APPS_ROOT = '/settings/apps';

export const LOGIC_FUNCTION_LIMITS = Object.freeze({
  nameMaxChars: 48,
  descriptionMaxChars: 300,
  sourceMaxBytes: 16_384,
  timeoutMinSeconds: 1,
  timeoutMaxSeconds: 900,
  timeoutDefaultSeconds: 300,
  httpPathMaxChars: 180,
  cronExpressionMaxChars: 100,
  guidedNameFilterMaxChars: 80,
  guidedResultLimitMax: 25,
  maxPerOwner: 50,
  searchMaxChars: 80,
  /** The Test input limit (be-exec LOGIC_FUNCTION_MAX_INPUT_BYTES, UTF-8 bytes). */
  inputMaxBytes: 8_192,
});

export const LOGIC_FUNCTION_NAME_PATTERN = /^[a-z][a-z0-9-]{1,47}$/;
export const LOGIC_FUNCTION_HTTP_PATH_PATTERN = /^\/[\w-]+(?:\/[\w-]+)*$/;
export const LOGIC_FUNCTION_CRON_PATTERN = /^[\d*,/-]+(?:\s+[\d*,/-]+){4}$/;

export const HTTP_METHODS: readonly LogicFunctionHttpMethod[] = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];
export const DATABASE_EVENTS: readonly LogicFunctionDatabaseEvent[] = ['created', 'updated', 'deleted'];

/**
 * The lookups a logic function may read (be-exec `LOGIC_FUNCTION_LOOKUPS`): a UI mirror only, used to offer the right
 * Guided choices. The server decides every run (the lookup's flag, its arguments, its declared fields).
 */
export const GUIDED_LOOKUPS: Readonly<Record<string, { label: string; nameFilter: boolean; limit: boolean }>> = {
  find_shifts: { label: 'List shifts', nameFilter: true, limit: true },
  list_unfilled_shifts: { label: 'Unfilled shifts', nameFilter: true, limit: true },
  get_fill_rate: { label: 'Fill rate', nameFilter: false, limit: false },
  get_rota_coverage_gaps: { label: 'Coverage gaps', nameFilter: true, limit: true },
  get_venue_summary: { label: 'Venue summary', nameFilter: true, limit: false },
  get_staff_availability: { label: 'Staff availability (counts)', nameFilter: false, limit: false },
};
