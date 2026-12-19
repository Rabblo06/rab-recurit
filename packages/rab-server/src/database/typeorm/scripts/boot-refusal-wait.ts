/**
 * Perf step 7: the growing wait of a refused API start, for packages/rab-docker/rab/api-prestart.sh (fail_after_delay).
 *
 * Counts this refusal in Redis and sleeps min(CREWFLOW_STARTUP_FAILURE_DELAY_SECONDS × 2^(n−1), 30 min) (5 min when Redis
 * cannot count it), exactly like main.js's own refusals (engine/utils/boot-refusal-backoff.ts, one shared count per
 * deployment, reset by main.js once it listens). Opens NO database connection and reads no database variable; logs only the
 * delay and the count (and, after more than 3 refusals in a row, one ALERT line, while it binds PORT with the 503-only
 * health responder for the length of the wait, released before main.js could run). Exit 0 after the wait; any unexpected failure exits 1 and the shell falls back to its fixed wait.
 * Deliberately does NOT import dotenv (the API start's environment is the container's).
 */
import { waitAfterBootRefusal } from '../../../engine/utils/boot-refusal-backoff';

waitAfterBootRefusal({ label: 'api-prestart' }).then(
  () => process.exit(0),
  () => process.exit(1),
);
