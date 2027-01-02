/**
 * H250: the start scripts' URL builder. api-prestart.sh and worker-start.sh run it inside a command substitution when their
 * PG_DATABASE_URL is empty (compose pins it ""), so its stdout never reaches argv or a log:
 *   node packages/rab-server/dist/database/typeorm/scripts/owner-login/owner-url-from-target.js <file>
 * It reads db-setup's credential-free hand-over line from <file> (at most DB_TARGET_MAX_BYTES + 1 bytes; one trailing
 * newline allowed) and APP_SECRET from the environment, and prints exactly one line on stdout: the crewflow_owner URL (the
 * same address, the login crewflow_owner, the password derived from APP_SECRET). Any problem (a missing, empty, unreadable
 * or malformed file: a login or password in it, a role option, a transaction-pooler shape, another scheme; a missing or
 * weak APP_SECRET) prints ONE fixed line on stderr, nothing on stdout, and exits 64. It never connects and never logs a
 * value.
 */
import { closeSync, openSync, readdirSync, readSync } from 'node:fs';
import { dirname } from 'node:path';

import { DB_TARGET_MAX_BYTES, DB_TARGET_MESSAGES, DbTargetError, isAllowedDbTargetEntry, ownerUrlFromDbTarget } from '../../../owner-login/db-target';
import { OneUrlConfigError } from '../../../owner-login/one-url';

function assertOnlyHandOver(file: string): void {
  let names: string[];
  try {
    names = readdirSync(dirname(file));
  } catch {
    throw new DbTargetError(DB_TARGET_MESSAGES.missing);
  }
  if (names.some((name) => !isAllowedDbTargetEntry(name))) throw new DbTargetError(DB_TARGET_MESSAGES.unexpectedEntries);
}

function readLine(file: string): string {
  assertOnlyHandOver(file);
  let fd: number;
  try {
    fd = openSync(file, 'r');
  } catch {
    throw new DbTargetError(DB_TARGET_MESSAGES.missing);
  }
  try {
    const buffer = Buffer.alloc(DB_TARGET_MAX_BYTES + 2);
    let length = 0;
    for (;;) {
      let read: number;
      try {
        read = readSync(fd, buffer, length, buffer.length - length, null);
      } catch {
        throw new DbTargetError(DB_TARGET_MESSAGES.missing);
      }
      if (read === 0) break;
      length += read;
      if (length >= buffer.length) throw new DbTargetError(DB_TARGET_MESSAGES.tooLong);
    }
    const text = buffer.subarray(0, length).toString('utf8');
    return text.endsWith('\n') ? text.slice(0, -1) : text;
  } finally {
    closeSync(fd);
  }
}

function main(): number {
  const args = process.argv.slice(2);
  if (args.length !== 1 || args[0] === '') {
    console.error('[db-target] REFUSED - owner-url-from-target takes exactly one argument: the hand-over file.'); // eslint-disable-line no-console
    return 64;
  }
  try {
    process.stdout.write(`${ownerUrlFromDbTarget(readLine(args[0]!), process.env.APP_SECRET)}\n`);
    return 0;
  } catch (error) {
    const message = error instanceof OneUrlConfigError || error instanceof DbTargetError ? error.message : `unexpected ${error instanceof Error ? error.name : 'error'} (values not shown)`;
    console.error(`[db-target] REFUSED - ${message}`); // eslint-disable-line no-console
    return 64;
  }
}

process.exitCode = main();
