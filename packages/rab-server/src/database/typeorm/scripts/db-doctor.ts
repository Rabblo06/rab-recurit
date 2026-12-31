/**
 * One-URL plan §2.7: the operator's `db:doctor` (boot-checks/db-doctor.ts). Read-only; connects as crewflow_owner only
 * (in one-URL mode one-url-env swaps PG_DATABASE_URL for the derived crewflow_owner URL first, so the admin login is never
 * used here). Prints one plain-English line per check and a summary; exit 0 when healthy, 1 on any FAIL.
 *   node packages/rab-server/dist/database/typeorm/scripts/db-doctor.js
 * Production is selected the CLI way, with DB_TARGET=production. Deliberately does NOT import dotenv.
 */
import '../../owner-login/one-url-env'; // One-URL plan §2: before anything reads PG_DATABASE_URL
import { runDbDoctor } from '../../boot-checks/db-doctor';

runDbDoctor({ processName: 'cli' }).then(
  (result) => process.exit(result.ok ? 0 : 1),
  (error: unknown) => {
    console.error(`[db-doctor] FAILED: ${error instanceof Error ? error.name : 'unknown error'}`); // eslint-disable-line no-console
    process.exit(1);
  },
);
