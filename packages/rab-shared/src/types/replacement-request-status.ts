/**
 * Server-driven lifecycle for the replacement-staff automation (rab-worker
 * migration) — the worker creates rows and finds candidates; only an
 * authenticated manager's `POST /replacement-requests/:id/approve` can move
 * one to `offer_sent` (which calls the existing `OfferService.send()`
 * unchanged). There is no raw-status-from-client surface here the way
 * `assertTransition` guards `OfferStatus`/`ShiftAssignmentStatus` — kept as
 * a plain const object anyway so neither the worker job nor the controller
 * scatters bare string literals.
 */
export const ReplacementRequestStatus = {
  AWAITING_APPROVAL: 'awaiting_approval',
  /** The worker found zero eligible candidates — still a real, visible event for the manager, just nothing to approve yet. */
  NO_CANDIDATES: 'no_candidates',
  /**
   * PHASE 4 — a transient, atomically-claimed state (`UPDATE ... WHERE
   * status IN ('awaiting_approval','no_candidates') RETURNING`) held only
   * for the duration of the single transaction that revalidates the
   * candidate and calls `OfferService.sendOneWithManager`. Never visible to
   * the client across two separate requests: the transaction either
   * advances it to `offer_sent`/`cancelled` and commits, or an exception
   * rolls the whole thing back to whatever it was before the claim — never
   * left stuck here. This replaces a dead, never-referenced `APPROVED`
   * value the pre-Phase-4 flow never actually used (`approve()` used to
   * write `offer_sent` directly, with no intermediate claim at all — see
   * `WorkerEventSchema`-adjacent history in `replacement-request.service.ts`
   * for the double-approval race this closes).
   */
  APPROVING: 'approving',
  REJECTED: 'rejected',
  OFFER_SENT: 'offer_sent',
  /** The underlying shift was cancelled, or no longer needs a replacement, before/during a manager's approval attempt. */
  CANCELLED: 'cancelled',
} as const;
export type ReplacementRequestStatusType = (typeof ReplacementRequestStatus)[keyof typeof ReplacementRequestStatus];

/**
 * One person in a replacement request's candidate list (owner decision 8: "eligible staff, with the reasons shown").
 * No score and no rank: the list is in name order, eligible first, and the manager chooses.
 */
export interface ReplacementCandidateSnapshot {
  staffProfileId: string;
  firstName: string;
  lastName: string;
  /**
   * `false` = listed so the manager can see why not (`reasons`); never approvable. Absent on rows written before
   * decision 8, which held eligible people only.
   */
  eligible?: boolean;
  /** Plain-language facts: why this person is eligible, or every reason they are not. */
  reasons: string[];
  /**
   * @deprecated Rows written before decision 8 carried a point score. Never written now, never returned by the API,
   * never used for ordering.
   */
  score?: number;
}

/**
 * Approvable = eligible, and only when the flag is exactly `true`, or ABSENT on a row written before decision 8 (which held
 * eligible people only). Any other value (`false`, `null`, a string) is not approvable: fail closed (#334 review L2).
 */
export function isEligibleReplacementCandidate(c: Pick<ReplacementCandidateSnapshot, 'eligible'>): boolean {
  if (c.eligible === true) return true;
  return !Object.prototype.hasOwnProperty.call(c, 'eligible');
}

/** Name order (last, first, then id), the only order the API shows people in: never a stored or computed rank. */
export function compareReplacementCandidatesByName(
  a: Pick<ReplacementCandidateSnapshot, 'staffProfileId' | 'firstName' | 'lastName'>,
  b: Pick<ReplacementCandidateSnapshot, 'staffProfileId' | 'firstName' | 'lastName'>,
): number {
  return (
    String(a.lastName ?? '').localeCompare(String(b.lastName ?? ''), 'en-GB', { sensitivity: 'base' }) ||
    String(a.firstName ?? '').localeCompare(String(b.firstName ?? ''), 'en-GB', { sensitivity: 'base' }) ||
    (a.staffProfileId < b.staffProfileId ? -1 : a.staffProfileId > b.staffProfileId ? 1 : 0)
  );
}

/**
 * The candidate list as the API returns it: any pre-decision-8 `score` removed AND re-sorted by name, eligible first
 * (#334 review M1): a legacy row's stored order was the old score ranking, so it is never passed through.
 */
export function withoutCandidateScores(list: readonly ReplacementCandidateSnapshot[] | null | undefined): ReplacementCandidateSnapshot[] {
  const shown = (list ?? []).map(({ score: _score, ...rest }) => rest);
  const eligible = shown.filter(isEligibleReplacementCandidate).sort(compareReplacementCandidatesByName);
  const notEligible = shown.filter((c) => !isEligibleReplacementCandidate(c)).sort(compareReplacementCandidatesByName);
  return [...eligible, ...notEligible];
}
