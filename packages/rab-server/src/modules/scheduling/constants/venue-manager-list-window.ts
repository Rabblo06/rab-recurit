/**
 * Phase B M3 (owner, 2026-12-19; approved as SQL-REVIEW-DB-PRS.md §98 A, H40): a Venue Manager's default lists
 * (`GET /shifts`, `GET /offers`, `GET /shifts/sent`) show work whose shift starts at most this many days ago, plus all
 * future work. Measured against DATABASE time (`now() - make_interval(days => 90)`), never the client's clock, and only
 * when the request sends no date filter of its own. One request read by id (`GET /shifts/sent/:id`, the History tab)
 * is never windowed. A code constant on purpose: it is the owner's number, not an environment setting.
 */
export const VENUE_MANAGER_LIST_DAYS_BACK = 90;
