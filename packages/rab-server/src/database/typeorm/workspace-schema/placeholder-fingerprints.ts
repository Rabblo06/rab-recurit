/**
 * Review C-1c: a structural workspace migration never bakes a PLACEHOLDER fingerprint into core.provision_workspace on a real
 * database. The chain's unmeasured levels declare values made of zeros with a short level tag (0000…0026); a measured v2
 * fingerprint is a 64-hex digest, and one starting with 32 zero digits has probability 2^-128, so "32 leading zeros" names a
 * placeholder without a list to keep in step.
 *
 * Disposable test databases only (the DATABASE-level marker `crewflow.disposable_test_database=true` read from the catalog, so a
 * session SET or a connection option cannot fake it): the migration still runs, so CI can build the database and measure the
 * real values (`[lNN-fp]`). Anywhere else the migration refuses before changing anything. See THREAT-MODEL (review C-1c).
 */
export const PLACEHOLDER_FINGERPRINT_PATTERN = /^0{32}[0-9a-f]{32}$/;

/** The catalog-level disposable test database marker (pg_db_role_setting, database-wide, any role). */
export const DISPOSABLE_TEST_DATABASE_MARKER_SQL = `SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_db_role_setting s
                 JOIN pg_catalog.pg_database d ON d.oid = s.setdatabase, pg_catalog.unnest(s.setconfig) cfg
                WHERE d.datname = pg_catalog.current_database() AND s.setrole = 0 AND cfg = 'crewflow.disposable_test_database=true') AS disposable`;

/** Pure: every declared major whose value is a placeholder, as `PostgreSQL <major> (<value>)`; empty = all measured. */
export function placeholderFingerprints(fingerprints: Readonly<Partial<Record<number, string>>>): string[] {
  return Object.entries(fingerprints)
    .filter(([, v]) => typeof v === 'string' && PLACEHOLDER_FINGERPRINT_PATTERN.test(v))
    .map(([major, v]) => `PostgreSQL ${major} (${v})`)
    .sort();
}

type Query = (sql: string, params?: unknown[]) => Promise<unknown>;

/**
 * Refuses (throws, nothing changed) when any declared major of `level` is a placeholder, unless this is a marked disposable
 * test database. Every major is checked, not only the running one: a release ships one command for every supported major.
 */
export async function assertMeasuredFingerprints(
  query: Query,
  migrationName: string,
  level: number,
  fingerprints: Readonly<Partial<Record<number, string>>>,
): Promise<void> {
  const placeholders = placeholderFingerprints(fingerprints);
  if (placeholders.length === 0) return;
  const [row] = (await query(DISPOSABLE_TEST_DATABASE_MARKER_SQL)) as Array<{ disposable?: boolean }>;
  if (row?.disposable === true) {
    // eslint-disable-next-line no-console
    console.warn(`[placeholder-fingerprint] ${migrationName}: level ${level} declares placeholder fingerprints (${placeholders.join(', ')}); allowed on this disposable test database only`);
    return;
  }
  throw new Error(
    `${migrationName}: refusing to run up(): the level-${level} fingerprints are PLACEHOLDERS, not measured values: ${placeholders.join(', ')}. Measure them ([l${level}-fp]) and commit them first. Nothing was changed.`,
  );
}
