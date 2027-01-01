/**
 * Security review of #493, L1: the one-URL swap for the START SCRIPTS. api-prestart.sh (after the migrate child, before the
 * scheduler registration, the owner CLI one-off and main.js) and worker-start.sh (before the Worker) run it inside a
 * command substitution, so its stdout never reaches argv or a log. They then export the derived URL as PG_DATABASE_URL and
 * the digest as CREWFLOW_ONE_URL_SOURCE_DIGEST before `exec /sbin/tini ...`. tini, main.js and the Worker therefore never
 * start with the admin URL in their environment (/proc/<pid>/environ keeps the environment a process was started with, so a
 * swap inside node alone cannot remove it).
 *
 * Input: the environment only (PG_DATABASE_URL, APP_SECRET and the one-URL refusals of one-url.ts); no argument, no file, no
 * dotenv. Output on success: exactly one line, `<64 hex digest of the admin URL>:<the crewflow_owner URL>`, on stdout, and
 * nothing else. On any refusal: one value-free line on stderr and exit 64; nothing on stdout. It never connects.
 */
import { oneUrlSourceDigestHex, OneUrlConfigError, planOneUrl } from '../../../owner-login/one-url';

function main(): number {
  try {
    const plan = planOneUrl(process.env);
    if (plan.mode !== 'one-url') {
      console.error('[one-url] REFUSED - PG_DATABASE_URL is not an admin login that one-URL mode can swap (the start script and the swap disagree). Value not shown.'); // eslint-disable-line no-console
      return 64;
    }
    process.stdout.write(`${oneUrlSourceDigestHex(plan.adminUrl)}:${plan.ownerUrl}\n`);
    return 0;
  } catch (error) {
    // Fixed text only (OneUrlConfigError); anything else is reported by its class name, never by its message.
    const message = error instanceof OneUrlConfigError ? error.message : `unexpected ${error instanceof Error ? error.name : 'error'} (values not shown)`;
    console.error(`[one-url] REFUSED - ${message}`); // eslint-disable-line no-console
    return 64;
  }
}

process.exitCode = main();
