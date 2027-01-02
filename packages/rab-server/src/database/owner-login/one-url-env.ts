/**
 * One-URL plan §2 / H250: the side-effect import that every runtime entrypoint loads right after dotenv, before anything
 * reads the database settings. These are the API (main.ts), the Worker (rab-worker main.ts), the scheduler registration,
 * the read-only pending-migration check, db:doctor and the owner CLI one-off (command/main.ts).
 *
 * H250 (owner decision 2027-01-02 05:55, the Twenty Helm way): none of these processes may receive the admin URL. Only the
 * one-shot db-setup job does, and only its migrate child (twenty-migrate.ts, which calls applyOneUrlEnv itself with
 * keepAdminUrl) connects with it. So an admin login in PG_DATABASE_URL (one-URL mode) is REFUSED here (exit 64, one
 * value-free line), where #493 swapped it for the derived crewflow_owner URL. A crewflow_owner URL passes through
 * (applyOneUrlEnv records that this process resolved its settings, for oneUrlNotSwappedProblem).
 */
import { applyOneUrlEnv, ONE_URL_MESSAGES, OneUrlConfigError, planOneUrl } from './one-url';

try {
  if (planOneUrl(process.env).mode === 'one-url') throw new OneUrlConfigError(ONE_URL_MESSAGES.adminLoginInRuntime);
  applyOneUrlEnv(process.env);
} catch (error) {
  // Fixed text only (OneUrlConfigError); anything else is reported by its class name, never by its message.
  const message = error instanceof OneUrlConfigError ? error.message : `unexpected ${error instanceof Error ? error.name : 'error'} (values not shown)`;
  console.error(`[one-url] REFUSED - ${message}`); // eslint-disable-line no-console
  process.exit(64);
}
