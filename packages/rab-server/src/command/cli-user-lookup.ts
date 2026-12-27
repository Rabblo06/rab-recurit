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
 * (moved here unchanged from grant-platform-admin.command.ts; the statement text is the same). No tenant context can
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
    orgFilter = `AND o.slug = $${params.length}`;
  }
  return inSecureOwnerTransaction(dataSource, { readOnly: true }, (manager) =>
    manager.query<CliUserCandidate[]>(
      // sql-injection-reviewed: dynamic WHERE assembled only from literal fragments and $n / :named placeholders (values pushed to params); identifiers come from allow-lists. Reviewed 2026-11-04.
      `SELECT u.id, u.organisation_id, o.slug AS org_slug, u.email
           FROM core."user" u
           JOIN core.organisation o ON o.id = u.organisation_id
          WHERE u.email = $1 AND u.deleted_at IS NULL ${orgFilter}`,
      params,
    ),
  );
}
