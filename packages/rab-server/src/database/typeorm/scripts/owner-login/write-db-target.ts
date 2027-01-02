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
import { closeSync, fsyncSync, openSync, readdirSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { DbTargetError, dbTargetFromAdminUrl, ownerUrlFromDbTarget } from '../../../owner-login/db-target';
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
  // A run killed mid-write leaves a `.target.<random>.tmp` behind: db-setup is the only writer (one one-shot job), so any such
  // leftover is removed first, and the new name is random (a container's pid repeats across runs), so `wx` never collides.
  let leftovers: string[] = [];
  try {
    leftovers = readdirSync(dirname(file)).filter((name) => /^\.target\.[0-9a-f]{16}\.tmp$/.test(name));
  } catch {
    // a missing directory is reported by the write below, with its fixed line
  }
  for (const name of leftovers) {
    try {
      unlinkSync(join(dirname(file), name));
    } catch {
      // best effort: the rename below replaces the target either way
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
