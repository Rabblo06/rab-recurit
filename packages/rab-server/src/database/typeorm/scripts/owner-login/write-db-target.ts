/**
 * H250: db-setup's last step. db-setup.sh runs it after the migrate child has set up crewflow_owner, applied the migrations,
 * removed CREATEROLE and passed db:doctor:
 *   node packages/rab-server/dist/database/typeorm/scripts/owner-login/write-db-target.js <file>
 * It reads the admin URL (PG_DATABASE_URL, one-URL mode: planOneUrl must accept it, APP_SECRET included) and writes the
 * credential-free hand-over line (db-target.ts) to <file> atomically (a temporary file in the same directory, then a
 * rename), mode 0644. Fail closed: the line must rebuild into exactly the crewflow_owner URL planOneUrl derives.
 * Output: one fixed line. Never a URL, a host, a login, a password or a database name. Exit 0 ok, 64 refusal.
 */
import { randomBytes } from 'node:crypto';
import { closeSync, fsyncSync, lstatSync, openSync, readdirSync, renameSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { DB_TARGET_TEMP_NAME, DbTargetError, dbTargetFromAdminUrl, ownerUrlFromDbTarget } from '../../../owner-login/db-target';
import { OneUrlConfigError, planOneUrl } from '../../../owner-login/one-url';

function main(): number {
  const args = process.argv.slice(2);
  if (args.length !== 1 || args[0] === '') {
    console.error('[db-target] REFUSED - write-db-target takes exactly one argument: the hand-over file.'); // eslint-disable-line no-console
    return 64;
  }
  const file = args[0]!;
  let line: string;
  try {
    const plan = planOneUrl(process.env);
    if (plan.mode !== 'one-url') {
      console.error('[db-target] REFUSED - PG_DATABASE_URL is not an admin login (one-URL mode), so there is no database address to hand over. Value not shown.'); // eslint-disable-line no-console
      return 64;
    }
    line = dbTargetFromAdminUrl(plan.adminUrl);
    if (ownerUrlFromDbTarget(line, process.env.APP_SECRET) !== plan.ownerUrl) {
      throw new DbTargetError('The hand-over address does not rebuild into the crewflow_owner URL db-setup set up. Value not shown.');
    }
  } catch (error) {
    const message = error instanceof OneUrlConfigError || error instanceof DbTargetError ? error.message : `unexpected ${error instanceof Error ? error.name : 'error'} (values not shown)`;
    console.error(`[db-target] REFUSED - ${message}`); // eslint-disable-line no-console
    return 64;
  }
  // Security review of #656, LOW-2: the directory may hold only the hand-over. db-setup is its only writer, so before writing it
  // removes every other entry: a reused pre-2026-11-18 volume's owner-password / target.json above all (the readers refuse
  // the directory while one is there), and a `.target.<random>.tmp` left by a run killed mid-write, but only once it is
  // older than 10 minutes (a concurrent db-setup's in-flight temp file is left alone). A directory or anything that cannot
  // be removed refuses (64), names not shown.
  const dir = dirname(file);
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    // a missing directory is reported by the write below, with its fixed line
  }
  for (const name of names) {
    if (name === 'target') continue;
    const path = join(dir, name);
    try {
      if (DB_TARGET_TEMP_NAME.test(name) && Date.now() - statSync(path).mtimeMs < 10 * 60_000) continue;
      if (lstatSync(path).isDirectory()) throw new Error('directory');
      unlinkSync(path);
    } catch (error) {
      // Gone already (a concurrent db-setup renamed or removed it): nothing to do.
      if (error !== null && typeof error === 'object' && (error as { code?: unknown }).code === 'ENOENT') continue;
      console.error('[db-target] REFUSED - the hand-over directory holds an entry db-setup could not remove (name not shown): empty the crewflow-db-target volume, then run db-setup again.'); // eslint-disable-line no-console
      return 64;
    }
  }
  const tmp = join(dirname(file), `.target.${randomBytes(8).toString('hex')}.tmp`);
  try {
    const fd = openSync(tmp, 'wx', 0o644);
    try {
      writeSync(fd, `${line}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, file);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {
      // nothing to remove
    }
    const code = error !== null && typeof error === 'object' && 'code' in error ? String((error as { code: unknown }).code).replace(/[^A-Z0-9_]/g, '') : 'unknown';
    console.error(`[db-target] REFUSED - the hand-over file could not be written (${code}): is the crewflow-db-target volume mounted read-write on db-setup?`); // eslint-disable-line no-console
    return 64;
  }
  console.log('[db-target] the database address (no login, no password) is handed over to rab-api and rab-worker'); // eslint-disable-line no-console
  return 0;
}

process.exitCode = main();
