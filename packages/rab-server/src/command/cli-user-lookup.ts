import { DataSource } from 'typeorm';

import { inSecureOwnerTransaction } from './ops/secure-owner-acting';

/** One live (not deleted) user an operator named on the command line. */
export interface CliUserCandidate {
  id: string;
  organisation_id: string;
  org_slug: string;
  email: string;
}

/**
 * The CLI's pre-auth "which user is this email" lookup, shared by `grant-platform-admin` and `mfa:break-glass-reset`
 * (moved here unchanged from grant-platform-admin.command.ts; the statement text is S8-1 statement 4's, SQL-REVIEW §122, byte for byte: §160). No tenant context can
 * exist yet, so it reads as the table owner, READ ONLY (O-2, ops/secure-owner-acting.ts).
 *
 * `email` alone does not identify a user: `core.user` is unique on `(organisation_id, email)`, so the same address can
 * exist in more than one organisation. Callers fail closed on more than one match and ask for `--org`.
 */
export function findCliUsersByEmail(dataSource: DataSource, email: string, orgSlug?: string): Promise<CliUserCandidate[]> {
  const params: unknown[] = [email];
  let orgFilter = '';
  if (orgSlug) {
    params.push(orgSlug);
    orgFilter = `AND o.slug OPERATOR(public.=) $${params.length}::public.citext`;
  }
  // Recruit §8 (S8-1): citext's case-insensitive `=` lives in `public`; it is named, so the match never depends on the
  // session search_path (without `public` a bare `=` falls back to pg_catalog's case-sensitive text = text).
  return inSecureOwnerTransaction(dataSource, { readOnly: true }, (manager) =>
    manager.query<CliUserCandidate[]>(
      // sql-injection-reviewed: dynamic WHERE assembled only from literal fragments and $n / :named placeholders (values pushed to params); identifiers come from allow-lists. Reviewed 2026-11-04.
      `SELECT u.id, u.organisation_id, o.slug AS org_slug, u.email
           FROM core."user" u
           JOIN core.organisation o ON o.id = u.organisation_id
          WHERE u.email OPERATOR(public.=) $1::public.citext AND u.deleted_at IS NULL ${orgFilter}`,
      params,
    ),
  );
}
