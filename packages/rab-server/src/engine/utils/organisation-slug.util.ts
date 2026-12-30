import { ConflictException } from '@nestjs/common';

import { HOST_LABEL_RESERVED_PREFIX_PATTERN } from '../../database/typeorm/core/host-label-reserved-list';
import { trimEdgeChar } from './slug.util';

/** BUG-016: the most slugs `resolveUniqueOrganisationSlug` tries before it fails with a 409 (owner H39 B1: 50). */
export const MAX_SLUG_ATTEMPTS = 50;

/** The reserved-prefix rule of core.host_label_is_reserved, as one regular expression (host-label-reserved-list.ts). */
const RESERVED_SLUG_PREFIX = new RegExp(HOST_LABEL_RESERVED_PREFIX_PATTERN);

/** The answer when every candidate is taken: the same 409 for every caller. */
export const NO_FREE_SLUG_MESSAGE = 'No free subdomain could be found for this organisation name. Choose a different name.';

/**
 * The first free organisation slug among `base`, `base-2` … `base-${MAX_SLUG_ATTEMPTS}` (BUG-016, H39 B1 option a; §161 A
 * moved the loop here so onboarding and the first-run sign-up choose candidates the same way).
 *
 * - `organisation_slug_taken` refuses reserved host labels, so a base caught by a reserved PREFIX rule ("API Team" →
 *   `api-team`) would make every `${base}-N` reserved too. Such a base is prefixed with `org-` (`org-api-team`). The same
 *   holds for a base that is exactly a prefix stem ("API" → `api`, "WWW", "Crewflow"): `api` does not match `^api-`, but
 *   every suffix candidate `api-N` does, so the test is also run on `${slug}-` (`org-api`).
 * - A base reserved only as an exact label (`demo`, or the `organisation` fallback) keeps its name and gets `-2`.
 * - `maxLength` (first-run: the 63 characters its function accepts) cuts each candidate's base so base plus suffix fits,
 *   with no trailing `-`. Without it a candidate is never cut (onboarding, unchanged).
 * - After MAX_SLUG_ATTEMPTS taken candidates it fails with a clear 409 instead of looping without end.
 *
 * `isTaken` runs the caller's own check (the §91 statement `SELECT core.organisation_slug_taken($1, $2)` at each call site),
 * so this file holds no SQL.
 */
export async function resolveUniqueOrganisationSlug(
  slug: string,
  isTaken: (candidate: string) => Promise<boolean>,
  opts: { maxLength?: number } = {},
): Promise<string> {
  const base = RESERVED_SLUG_PREFIX.test(slug) || RESERVED_SLUG_PREFIX.test(`${slug}-`) ? `org-${slug}` : slug;
  for (let attempt = 1; attempt <= MAX_SLUG_ATTEMPTS; attempt += 1) {
    const suffix = attempt === 1 ? '' : `-${attempt}`;
    const stem = opts.maxLength === undefined ? base : trimEdgeChar(base.slice(0, opts.maxLength - suffix.length), '-');
    const candidate = `${stem}${suffix}`;
    if (!(await isTaken(candidate))) return candidate;
  }
  throw new ConflictException(NO_FREE_SLUG_MESSAGE);
}
