/**
 * H250 (owner decision 2027-01-02 05:55, "database setup the Twenty Helm way"): the db-setup hand-over.
 *
 * Twenty's Helm chart runs wait-for-db and ensure-database-exists as init containers, then starts the server with only the
 * app user's URL. Crewflow's equivalent under Docker Compose: the one-shot db-setup job alone holds the admin URL (its
 * PG_DATABASE_URL). When it has set up crewflow_owner, applied the migrations, removed CREATEROLE and passed db:doctor, it
 * writes ONE credential-free line, the database's address:
 *
 *   postgresql://<host>:<port>/<database>?<query>
 *
 * to the crewflow-db-target volume (DB_TARGET_FILE). rab-api and rab-worker mount that volume read-only and build their own
 * crewflow_owner URL from it: the same address, the login crewflow_owner and the password derived from APP_SECRET
 * (deriveOwnerPassword, one-url.ts). Compose cannot cut the host out of a URL, so this file is how the operator's inputs stay
 * "the admin URL + APP_SECRET".
 *
 * The line carries no login and no password. It is still validated on both sides, fail closed, with fixed value-free
 * messages (DbTargetError): one line, at most DB_TARGET_MAX_BYTES, the postgres:// or postgresql:// scheme, no userinfo, no
 * fragment, parseable by the URL policy, no transaction-pooler shape, no `-c role=` option. The rebuilt URL must parse to
 * exactly crewflow_owner, the derived password and the same database. Pure: no I/O here (the two scripts read and write).
 */
import { parsePgUrl, PgConfigError, type PgTarget } from '../postgres/pg-url-policy';
import { deriveOwnerPassword } from './one-url';
import { OWNER_LOGIN, sameDatabase } from './owner-credential';

/** Where db-setup writes the hand-over and rab-api / rab-worker read it (the crewflow-db-target volume). */
export const DB_TARGET_DIR = '/run/crewflow/db-target';
export const DB_TARGET_FILE = `${DB_TARGET_DIR}/target`;
/** A database address is short; anything longer is refused rather than parsed. */
export const DB_TARGET_MAX_BYTES = 2048;

const LABEL = 'the db-setup hand-over';

export class DbTargetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DbTargetError';
  }
}

export const DB_TARGET_MESSAGES = Object.freeze({
  missing: `${LABEL} (${DB_TARGET_FILE}) is missing or unreadable: db-setup writes it when it completes. Start the stack with docker compose up (rab-api and rab-worker depend on db-setup completing successfully), or run db-setup again. Refusing to start.`,
  empty: `${LABEL} (${DB_TARGET_FILE}) is empty. Run db-setup again. Refusing to start.`,
  tooLong: `${LABEL} (${DB_TARGET_FILE}) is longer than ${DB_TARGET_MAX_BYTES} bytes. Run db-setup again. Value not shown. Refusing to start.`,
  shape: `${LABEL} (${DB_TARGET_FILE}) is not one line of the form postgresql://host:port/database?options. Run db-setup again. Value not shown. Refusing to start.`,
  userinfo: `${LABEL} (${DB_TARGET_FILE}) carries a login or a password: it must hold the database address only. Run db-setup again. Value not shown. Refusing to start.`,
  unparseable: `${LABEL} (${DB_TARGET_FILE}) is not a database address the URL policy accepts. Run db-setup again. Value not shown. Refusing to start.`,
  pooler: `${LABEL} (${DB_TARGET_FILE}) names a transaction pooler: crewflow_owner needs a real session (the direct host and port). Value not shown. Refusing to start.`,
  roleOption: `${LABEL} (${DB_TARGET_FILE}) sets a session role in its options (-c role=...). Value not shown. Refusing to start.`,
  rebuildFailed: `${LABEL} could not be turned into the crewflow_owner URL (same host, port, database and options). Run db-setup again. Value not shown. Refusing to start.`,
  unexpectedEntries: `${LABEL} directory (${DB_TARGET_DIR}) holds files other than the hand-over (e.g. an owner-password or target.json left by a pre-2026-11-18 image on a reused volume). Run db-setup again: it removes them. Names and values not shown. Refusing to start.`,
  adminUnusable: 'The admin URL could not be reduced to a credential-free database address (same host, port, database and options). Use a plain postgresql://user:password@host:port/database?sslmode=verify-full URL. Value not shown.',
});

function parseOrNull(raw: string, label: string): PgTarget | null {
  try {
    return parsePgUrl(raw, label);
  } catch (error) {
    if (error instanceof PgConfigError) return null;
    throw error;
  }
}

/** The address part of a postgres URL: between `scheme://` and the first / ? or #. */
function authorityOf(raw: string): string | null {
  const match = /^postgres(?:ql)?:\/\/([^/?#]*)/.exec(raw);
  return match === null ? null : match[1]!;
}

/**
 * The credential-free hand-over line for an admin URL that planOneUrl already accepted (one-URL mode). Throws DbTargetError
 * (fixed text) when the reduced address would not rebuild into exactly the same database.
 */
export function dbTargetFromAdminUrl(adminUrl: string): string {
  const admin = parseOrNull(adminUrl.trim(), 'PG_DATABASE_URL');
  if (admin === null) throw new DbTargetError(DB_TARGET_MESSAGES.adminUnusable);
  let line: string;
  try {
    const url = new URL(adminUrl.trim());
    url.username = '';
    url.password = '';
    url.hash = '';
    line = url.toString();
  } catch {
    throw new DbTargetError(DB_TARGET_MESSAGES.adminUnusable);
  }
  // Fail closed: the line must pass the reader's own checks and name the same database as the admin URL.
  let target: PgTarget;
  try {
    target = checkDbTargetLine(line);
  } catch {
    throw new DbTargetError(DB_TARGET_MESSAGES.adminUnusable);
  }
  if (!sameDatabase(admin, target)) throw new DbTargetError(DB_TARGET_MESSAGES.adminUnusable);
  return line;
}

/**
 * Validates one hand-over line (the file's content with at most one trailing newline removed by the caller's read) and
 * returns its parsed address. Throws DbTargetError (fixed text).
 */
export function checkDbTargetLine(line: string): PgTarget {
  if (line === '') throw new DbTargetError(DB_TARGET_MESSAGES.empty);
  if (Buffer.byteLength(line, 'utf8') > DB_TARGET_MAX_BYTES) throw new DbTargetError(DB_TARGET_MESSAGES.tooLong);
  // One line, no surrounding or inner whitespace, no control characters, no fragment.
  if (!/^postgres(?:ql)?:\/\/[^\s#]+$/.test(line) || /[\u0000-\u001f\u007f]/.test(line)) throw new DbTargetError(DB_TARGET_MESSAGES.shape);
  const authority = authorityOf(line);
  if (authority === null || authority === '') throw new DbTargetError(DB_TARGET_MESSAGES.shape);
  if (authority.includes('@')) throw new DbTargetError(DB_TARGET_MESSAGES.userinfo);
  // The URL policy needs a login to parse; a fixed placeholder is used for the check only.
  const probe = parseOrNull(line.replace(/^(postgres(?:ql)?:\/\/)/, `$1${OWNER_LOGIN}:placeholder@`), 'PG_DATABASE_URL');
  if (probe === null) throw new DbTargetError(DB_TARGET_MESSAGES.unparseable);
  if (probe.transactionPooler !== null) throw new DbTargetError(DB_TARGET_MESSAGES.pooler);
  if (probe.sessionRoleOption !== null) throw new DbTargetError(DB_TARGET_MESSAGES.roleOption);
  return probe;
}

/**
 * The crewflow_owner URL rab-api / rab-worker connect with: the hand-over address, the login crewflow_owner and the password
 * derived from APP_SECRET. Throws DbTargetError or OneUrlConfigError (both fixed text). The result is SECRET.
 */
export function ownerUrlFromDbTarget(line: string, appSecret: string | undefined | null): string {
  const target = checkDbTargetLine(line);
  const password = deriveOwnerPassword(appSecret);
  let ownerUrl: string;
  try {
    const url = new URL(line);
    url.username = OWNER_LOGIN;
    url.password = password;
    ownerUrl = url.toString();
  } catch {
    throw new DbTargetError(DB_TARGET_MESSAGES.rebuildFailed);
  }
  const owner = parseOrNull(ownerUrl, 'PG_DATABASE_URL');
  if (owner === null || owner.user !== OWNER_LOGIN || owner.password !== password || !sameDatabase(target, owner) || owner.transactionPooler !== null || owner.sessionRoleOption !== null) {
    throw new DbTargetError(DB_TARGET_MESSAGES.rebuildFailed);
  }
  return ownerUrl;
}

/**
 * Security review of #656, LOW-2: the ONLY entries the hand-over directory may hold: the hand-over itself and db-setup's
 * in-flight temp file. Anything else (a reused pre-2026-11-18 volume's owner-password / target.json above all) is removed by
 * db-setup before it writes, and refused by the readers.
 */
export const DB_TARGET_TEMP_NAME = /^\.target\.[0-9a-f]{16}\.tmp$/;
export function isAllowedDbTargetEntry(name: string): boolean {
  return name === 'target' || DB_TARGET_TEMP_NAME.test(name);
}
