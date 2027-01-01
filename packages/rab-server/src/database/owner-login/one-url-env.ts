/**
 * One-URL plan §2 (Stream 2 PR 3): the side-effect import that every runtime entrypoint loads right after dotenv, before
 * anything reads the database settings. These are the API (main.ts), the Worker (rab-worker main.ts), the scheduler
 * registration, the read-only pending-migration check and the owner CLI one-off (command/main.ts).
 *
 * In one-URL mode (PG_DATABASE_URL logs in as your database's admin login), it replaces process.env.PG_DATABASE_URL with
 * the derived crewflow_owner URL. Every later reader, and every child process, sees only crewflow_owner. None of these
 * processes keeps the admin URL or ever connects with it; only the migrate child does (twenty-migrate.ts, which calls
 * applyOneUrlEnv itself with keepAdminUrl). A refusal prints one value-free line and exits 64 before anything connects.
 */
import { applyOneUrlEnv, ONE_URL_ACTIVE_LINE, OneUrlConfigError } from './one-url';

try {
  if (applyOneUrlEnv(process.env).mode === 'one-url') console.log(`[one-url] ${ONE_URL_ACTIVE_LINE}`); // eslint-disable-line no-console
} catch (error) {
  // Fixed text only (OneUrlConfigError); anything else is reported by its class name, never by its message.
  const message = error instanceof OneUrlConfigError ? error.message : `unexpected ${error instanceof Error ? error.name : 'error'} (values not shown)`;
  console.error(`[one-url] REFUSED - ${message}`); // eslint-disable-line no-console
  process.exit(64);
}
