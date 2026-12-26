import { classifyDatabase, readCatalogFacts, type InstallStateQuery } from '../../database/owner-login/install-state';

/**
 * BUG-020: the Worker's bounded empty-database wait (rab-worker core/runtime/schema-wait.ts) asks this, right after its
 * ledger read failed with SQLSTATE 42P01, whether the database is still empty. Lives on the Worker's import surface
 * (engine/worker-shared/) so the Worker never reaches into database/owner-login/ itself.
 *
 * It runs ONE read-only statement, the install-state classifier's own catalog-facts read (CATALOG_FACTS_SQL, pg_catalog
 * only, text unchanged), and maps it to three outcomes:
 *   'ledger-present'  a migration ledger exists now (created between the two reads); it is not read here
 *   'empty'           no ledger and classifyDatabase says EMPTY (no `core`, nothing foreign) or BOOTSTRAP-PARTIAL (`core`
 *                     owned by rab_owner with no relation)
 *   'other'           anything else (FOREIGN): never a wait
 * A read error is thrown unchanged.
 */
export type EmptyDatabaseVerdict = 'empty' | 'ledger-present' | 'other';

export async function classifyEmptyDatabase(query: InstallStateQuery, expected: readonly string[]): Promise<EmptyDatabaseVerdict> {
  const facts = await readCatalogFacts(query);
  if (facts.hasLedger) return 'ledger-present';
  const { state } = classifyDatabase(facts, expected, []);
  return state === 'EMPTY' || state === 'BOOTSTRAP-PARTIAL' ? 'empty' : 'other';
}
