/**
 * The Worker's entry point to the one-URL swap (one-URL plan §2, Stream 2 PR 3). It is a side-effect import that rab-worker's
 * main.ts and register-schedulers.ts load right after dotenv, through this surface (tools/check-import-boundaries.cjs):
 * the code lives in database/owner-login/one-url-env.ts. The Worker only derives the crewflow_owner URL and connects as
 * it; it never sets up the database.
 */
import '../../database/owner-login/one-url-env';
