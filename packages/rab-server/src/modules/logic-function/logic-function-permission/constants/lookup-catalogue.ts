/**
 * THE reviewed list of Crewflow lookups a logic function may read (`crewflow.read("<name>", filter)`), be-exec ReadPort.
 *
 * Each lookup IS one existing reviewed AI read tool (modules/ai/tools/read): the same ONE permission flag, the same strict
 * input, the same domain `assistant*` service method in its own short READ ONLY tenant transaction as the caller (layer 2
 * flag re-check, organisation-scoped query, resource / member-access scope, RLS, the tighter venue and staff predicates)
 * and the same output allowlist. A lookup adds nothing the tool cannot already read for the same person in chat.
 *
 * `fields` are the DECLARED fields a function may read from the result (a subset of the tool's output keys): anything
 * else is never returned and a function naming it fails FIELD_NOT_PERMITTED before any read. `nameFields` are the text
 * fields a name filter is matched against IN MEMORY (case-insensitive substring), never a query. `rows` is the result's
 * array (where a limit and the name filter apply).
 *
 * The first set mirrors the demo's guided mode (a lookup + a date or name filter + a result limit). Payroll lookups
 * (compare_payroll_runs, get_timesheet_approval_queue) are deliberately NOT offered: money and pay data need the owner's
 * decision first (plan-docs/apps-be-exec-PLAN.md, open question 4). No lookup is ever arbitrary SQL.
 */
export interface LogicFunctionLookupSpec {
  /** The lookup name a function uses; equal to the backing AI read tool's name. */
  readonly name: string;
  /** Plain label for the guided editor. */
  readonly label: string;
  /** Declared fields a function may read (top level and inside `rows`). */
  readonly fields: readonly string[];
  /** The result array the limit and name filter apply to, if any. */
  readonly rows?: string;
  /** Text fields of a row a name filter matches (empty: the lookup takes no name filter). */
  readonly nameFields: readonly string[];
  /** The backing tool accepts `limit`. */
  readonly limit: boolean;
}

const RANGE = ['range', 'from', 'to'] as const;

export const LOGIC_FUNCTION_LOOKUPS: readonly LogicFunctionLookupSpec[] = Object.freeze(
  [
    {
      name: 'find_shifts',
      label: 'List shifts',
      rows: 'shifts',
      fields: [...RANGE, 'total', 'listed', 'truncated', 'shifts', 'shiftId', 'venue', 'jobRole', 'startsAt', 'endsAt', 'status', 'required', 'confirmed', 'vacancies'],
      nameFields: ['venue', 'jobRole'],
      limit: true,
    },
    {
      name: 'list_unfilled_shifts',
      label: 'Unfilled shifts',
      rows: 'shifts',
      fields: [...RANGE, 'unfilledShiftCount', 'listed', 'truncated', 'shifts', 'shiftId', 'venue', 'jobRole', 'startsAt', 'endsAt', 'required', 'confirmed', 'vacancies', 'offersAwaitingReply', 'acceptedAwaitingConfirmation'],
      nameFields: ['venue', 'jobRole'],
      limit: true,
    },
    {
      name: 'get_fill_rate',
      label: 'Fill rate',
      fields: [...RANGE, 'shifts', 'fullyStaffedShifts', 'shiftsWithVacancies', 'seatsRequired', 'seatsFilled', 'seatsVacant', 'seatFillRatePercent', 'shiftFillRatePercent', 'truncated'],
      nameFields: [],
      limit: false,
    },
    {
      name: 'get_rota_coverage_gaps',
      label: 'Coverage gaps',
      rows: 'gaps',
      fields: [...RANGE, 'gapGroups', 'listed', 'truncated', 'gaps', 'date', 'venue', 'jobRole', 'shifts', 'seatsVacant'],
      nameFields: ['venue', 'jobRole'],
      limit: true,
    },
    {
      name: 'get_venue_summary',
      label: 'Venue summary',
      rows: 'venues',
      fields: [...RANGE, 'listed', 'truncated', 'shiftsIncluded', 'venues', 'venueId', 'venue', 'venueStatus', 'shifts', 'seatsRequired', 'seatsFilled', 'seatsVacant', 'unfilledShifts', 'offersAwaitingReply'],
      nameFields: ['venue'],
      limit: false,
    },
    {
      name: 'get_staff_availability',
      label: 'Staff availability (counts)',
      rows: 'byDay',
      fields: [...RANGE, 'activeStaff', 'truncated', 'byDay', 'date', 'weekday', 'declaredAvailable', 'availableNotBooked', 'booked', 'notDeclared'],
      nameFields: [],
      limit: false,
    },
  ].map((spec) => Object.freeze({ ...spec, fields: Object.freeze([...spec.fields]), nameFields: Object.freeze([...spec.nameFields]) })),
);

export const LOGIC_FUNCTION_LOOKUP_BY_NAME: ReadonlyMap<string, LogicFunctionLookupSpec> = new Map(LOGIC_FUNCTION_LOOKUPS.map((l) => [l.name, l]));
