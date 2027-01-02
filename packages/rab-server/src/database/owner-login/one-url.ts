/**
 * One URL, like Twenty (one-URL plan §2, Stream 2 PR 3). The deployment sets ONE database setting, PG_DATABASE_URL, an
 * owner-level URL: your provider's admin login (DigitalOcean `doadmin`, Neon `neondb_owner`, the bundled superuser). Twenty
 * hands that URL to its server and its worker alike (twenty-docker entrypoint.sh runs setup-db, then the migrations, then the
 * server). Crewflow keeps its stricter runtime posture on top of that. Every process derives the crewflow_owner URL from the
 * admin URL and connects ONLY as crewflow_owner (NOSUPERUSER, NOBYPASSRLS, SET LOCAL ROLE on each request, FORCE RLS). Only
 * the migrate child (twenty-migrate.ts) ever opens a connection with the admin login itself: it creates or repairs
 * crewflow_owner, then closes that connection before the API serves.
 *
 *   - The crewflow_owner password is DERIVED. It is never stored and never a setting (plan §2.3): HKDF-SHA256 over APP_SECRET
 *     with its own label (ONE_URL_PASSWORD_INFO), 32 bytes, encoded as base64url. That gives 43 characters of A-Z a-z 0-9 _ -,
 *     which passes the strength floor and OWNER_APP_PASSWORD_PATTERN. The password is never logged, printed or put in an
 *     error.
 *   - One-URL mode applies only when PG_DATABASE_URL's login is NOT crewflow_owner and NOT one of Crewflow's schema roles.
 *     A crewflow_owner URL is today's model and passes through untouched. A schema-role login (crewflow_app, ...) is never
 *     treated as an admin login; the existing refusals decide it.
 *   - Owner decision H41 (2026-12-26, "yes"): capability decides, the host name is never rewritten. The bootstrap's
 *     capability probe (pg-session-probe: advisory lock + a SET that survives a statement) runs on every start and refuses
 *     with one line naming the provider's direct-host setting. A documented transaction-pooler URL shape is also refused
 *     here before connecting, in EVERY environment, the same shape check main already applies to every crewflow_owner URL
 *     (owner-credential.ts); the provider hint (Neon: the host without -pooler) is in the refusal text only.
 *   - Owner decision H42 (2026-12-26, "yes, with the limits"): an existing crewflow_owner whose password is not the derived
 *     one (APP_SECRET changed) is reset to it by the migrate child's bootstrap (one-url-start.ts, resetPasswordOnMismatch),
 *     only when the derived password fails to log in, with one AUDIT line per reset (never the value), and never for a
 *     SUPERUSER / BYPASSRLS (or otherwise privileged) role, which the bootstrap refuses before any write.
 *
 * Every error here is a OneUrlConfigError with fixed, value-free text: never a URL, login, host, password or secret. The
 * module is PURE except applyOneUrlEnv. That function replaces env.PG_DATABASE_URL in place and keeps only a SHA-256 digest
 * of the original value. The admin URL itself goes back only to the caller that asks for it (the migrate child); it is
 * kept nowhere else.
 */
import { createHash, hkdfSync, timingSafeEqual } from 'node:crypto';

import { LAYOUT_SCHEMA_ROLES } from '../boot-checks/owner-login-posture';
import { weakKeyMaterialReason } from '../../engine/core-modules/secret-encryption/keyring.util';
import { parsePgUrl, PgConfigError, type PgTarget } from '../postgres/pg-url-policy';
import { isStrongOwnerPassword, OWNER_LOGIN, sameDatabase } from './owner-credential';

/** The HKDF label of the crewflow_owner password. Changing it changes every derived password: never edit it; add a v2. */
export const ONE_URL_PASSWORD_INFO = 'crewflow:database:crewflow_owner-password:v1';
/** Derived key length (bytes). */
export const ONE_URL_PASSWORD_BYTES = 32;
/** APP_SECRET's floor (env.validation.ts: @MinLength(32)). Checked here too, before anything connects. */
export const ONE_URL_APP_SECRET_MIN_LENGTH = 32;

/** Logins that are never an admin login: crewflow_owner (today's model) and Crewflow's own schema roles. */
export const ONE_URL_RESERVED_LOGINS: readonly string[] = Object.freeze([OWNER_LOGIN, ...LAYOUT_SCHEMA_ROLES]);

/**
 * Settings of the retired db-setup / db-harden services. They are ambiguous in one-URL mode, so they are refused.
 * CREWFLOW_ROTATE_APP_PASSWORD (db-setup's one-deploy password change) is on the list because one-URL mode resets the
 * password itself when the derived one does not log in (owner decision H42); a separate opt-in would be ambiguous.
 */
export const ONE_URL_CONFLICTING_SETTINGS: readonly string[] = Object.freeze(['PG_ADMIN_URL', 'PG_ADMIN_DIRECT_URL', 'PG_DATABASE_SESSION_URL', 'CREWFLOW_ROTATE_APP_PASSWORD']);

const URL_LABEL = 'PG_DATABASE_URL';

/**
 * Security review of #493, L1: api-prestart.sh and worker-start.sh derive the crewflow_owner URL BEFORE their final exec
 * (one-url-owner-url.ts), so tini, main.js and the Worker never start with the admin URL in their environment. The SHA-256
 * of the admin URL travels in this variable (never the URL), so isOneUrlSourceValue keeps working after the swap.
 */
export const ONE_URL_SOURCE_DIGEST_ENV = 'CREWFLOW_ONE_URL_SOURCE_DIGEST';

export class OneUrlConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OneUrlConfigError';
  }
}

export const ONE_URL_MESSAGES = Object.freeze({
  appSecretMissing: `${URL_LABEL} logs in as your database's admin login (one-URL mode), and the crewflow_owner password is derived from APP_SECRET, which is empty or shorter than ${ONE_URL_APP_SECRET_MIN_LENGTH} characters. Set APP_SECRET (openssl rand -hex 48). Values not shown. Refusing before connecting.`,
  appSecretWeak: `${URL_LABEL} logs in as your database's admin login (one-URL mode), and the crewflow_owner password is derived from APP_SECRET, which is too weak (fewer than 8 different characters, or placeholder wording). Set a random APP_SECRET (openssl rand -hex 48). Values not shown. Refusing before connecting.`,
  transactionPooler: `${URL_LABEL} logs in as your database's admin login (one-URL mode) but names a transaction pooler. Setting up the database needs one real session: use your provider's DIRECT host and port (Neon: the host without -pooler; DigitalOcean: the direct port, not the connection pool). (Owner decision H41: never rewritten.) Host not shown. Refusing before connecting.`,
  sessionRoleOption: `${URL_LABEL} sets a session role in its options (-c role=...). In one-URL mode the URL is your admin login as it is: remove the role option. Refusing before connecting.`,
  conflictingSetting: (name: string) =>
    `${name} is set, but ${URL_LABEL} already logs in as your database's admin login (one-URL mode). ${name} belonged to the retired db-setup service: remove it.${name === 'CREWFLOW_ROTATE_APP_PASSWORD' ? ' One-URL mode resets crewflow_owner\'s password to the one derived from APP_SECRET itself when it does not log in (H42).' : ''} Value not shown. Refusing before connecting.`,
  lookAlikeLogin: `${URL_LABEL} logs in with a look-alike of a Crewflow role name (the same name in other letter case). Use your provider's admin login, or crewflow_owner itself. Login not shown. Refusing before connecting.`,
  deriveFailed: 'The crewflow_owner password could not be derived from APP_SECRET (fail closed). Values not shown. Refusing before connecting.',
  rebuildFailed: `${URL_LABEL} could not be turned into the crewflow_owner URL (same host, port, database and options). Use a plain postgresql://user:password@host:port/database?sslmode=verify-full URL. Value not shown. Refusing before connecting.`,
  // Security review of #493, I2: refused, never trimmed (a trimmed and an untrimmed secret derive different passwords).
  appSecretWhitespace: `${URL_LABEL} logs in as your database's admin login (one-URL mode), and the crewflow_owner password is derived from APP_SECRET, which starts or ends with whitespace (a space, a tab, or a CR from an env file). Remove it. Values not shown. Refusing before connecting.`,
  // Security review of #493, L2: a process that resolves its own database settings without the swap.
  notSwapped: `${URL_LABEL} is your database's admin login (one-URL mode), but this process did not swap it for the derived crewflow_owner URL before resolving its database settings, so it would connect as the admin login. Run it through the API or Worker start (api-prestart.sh / worker-start.sh), or set PG_DATABASE_URL to the crewflow_owner URL. Value not shown. Refusing before connecting.`,
  // Security review of #493, L1: the source digest the start script carries in its own variable.
  sourceDigestMalformed: `${ONE_URL_SOURCE_DIGEST_ENV} must be the 64 lower-case hex characters the start script sets, and only beside the crewflow_owner URL it derived. Value not shown. Refusing before connecting.`,
  // H250 (owner decision 2027-01-02 05:55): only the one-shot db-setup job (its migrate child) may hold the admin URL.
  adminLoginInRuntime: `${URL_LABEL} is your database's admin login, but this process (the API, the Worker, the scheduler registration, the pending-migration check, db:doctor or the owner CLI) never receives the admin URL: only the one-shot db-setup job sets up the database with it (H250). Leave ${URL_LABEL} unset here: the start scripts build the crewflow_owner URL from the db-setup hand-over and APP_SECRET. Value not shown. Refusing before connecting.`,
});

const present = (env: Record<string, string | undefined>, name: string): string | undefined => {
  const value = env[name];
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
};

/**
 * The crewflow_owner password for an APP_SECRET. It is deterministic (same secret, same password, so nothing is stored) and
 * 43 characters of base64url. Throws OneUrlConfigError (fixed text) for an empty or short secret. In the astronomically
 * unlikely case that the 32 bytes fail the strength floor (fewer than 10 distinct characters), the next counter label is
 * used. A weak value is never returned.
 */
export function deriveOwnerPassword(appSecret: string | undefined | null): string {
  if (typeof appSecret !== 'string' || appSecret.trim().length < ONE_URL_APP_SECRET_MIN_LENGTH) throw new OneUrlConfigError(ONE_URL_MESSAGES.appSecretMissing);
  // Security review of #493, I2: HKDF reads the exact bytes, so surrounding whitespace is refused, never trimmed (a CR from an
  // env file on one service only would derive a different password there).
  if (appSecret !== appSecret.trim()) throw new OneUrlConfigError(ONE_URL_MESSAGES.appSecretWhitespace);
  // Security review F1 of #493: the secret becomes the schema owner's password, so production's weak-secret rule (env
  // validation, which the migrate child never runs) applies here in EVERY environment, before anything connects.
  if (weakKeyMaterialReason(appSecret) !== null) throw new OneUrlConfigError(ONE_URL_MESSAGES.appSecretWeak);
  for (let counter = 0; counter < 8; counter += 1) {
    const suffix = counter === 0 ? '' : `:${counter}`;
    const bytes = Buffer.from(hkdfSync('sha256', Buffer.from(appSecret, 'utf8'), Buffer.alloc(0), `${ONE_URL_PASSWORD_INFO}${suffix}`, ONE_URL_PASSWORD_BYTES));
    const password = bytes.toString('base64url');
    if (isStrongOwnerPassword(password)) return password;
  }
  throw new OneUrlConfigError(ONE_URL_MESSAGES.deriveFailed);
}

export type OneUrlPlan =
  /** PG_DATABASE_URL is absent or unparseable, or its login is crewflow_owner or a schema role: nothing changes. */
  | { readonly mode: 'pass-through' }
  | {
      readonly mode: 'one-url';
      /** The derived crewflow_owner URL (same host, port, database, query). SECRET; non-enumerable. */
      readonly ownerUrl: string;
      /** The admin URL as given (trimmed). SECRET; non-enumerable. */
      readonly adminUrl: string;
    };

function hide<T extends object>(target: T, key: string, value: string): void {
  Object.defineProperty(target, key, { value, enumerable: false, writable: false, configurable: false });
}

function parseOrNull(raw: string): PgTarget | null {
  try {
    return parsePgUrl(raw, URL_LABEL);
  } catch (error) {
    if (error instanceof PgConfigError) return null;
    throw error;
  }
}

/** Pure: works out the mode and, in one-URL mode, both URLs. Never connects, never logs. Throws OneUrlConfigError (fixed text). */
export function planOneUrl(env: Record<string, string | undefined>): OneUrlPlan {
  const raw = present(env, URL_LABEL);
  if (raw === undefined) return { mode: 'pass-through' };
  // An unparseable URL: the login cannot be judged here. The URL policy refuses it later with its own value-free message.
  const admin = parseOrNull(raw);
  if (admin === null) return { mode: 'pass-through' };
  // A schema role is never an admin login, in any letter case (a look-alike such as Crewflow_App is not taken as one either).
  if (ONE_URL_RESERVED_LOGINS.includes(admin.user)) return { mode: 'pass-through' };
  if (ONE_URL_RESERVED_LOGINS.includes(admin.user.toLowerCase())) throw new OneUrlConfigError(ONE_URL_MESSAGES.lookAlikeLogin);

  for (const name of ONE_URL_CONFLICTING_SETTINGS) if (present(env, name) !== undefined) throw new OneUrlConfigError(ONE_URL_MESSAGES.conflictingSetting(name));
  if (admin.transactionPooler !== null) throw new OneUrlConfigError(ONE_URL_MESSAGES.transactionPooler);
  if (admin.sessionRoleOption) throw new OneUrlConfigError(ONE_URL_MESSAGES.sessionRoleOption);
  const password = deriveOwnerPassword(env.APP_SECRET);

  let ownerUrl: string;
  try {
    const url = new URL(raw);
    url.username = OWNER_LOGIN;
    url.password = password;
    ownerUrl = url.toString();
  } catch {
    throw new OneUrlConfigError(ONE_URL_MESSAGES.rebuildFailed);
  }
  // Fail closed: the rebuilt URL must parse to exactly crewflow_owner, the derived password and the SAME database.
  const owner = parseOrNull(ownerUrl);
  if (owner === null || owner.user !== OWNER_LOGIN || owner.password !== password || !sameDatabase(admin, owner) || owner.transactionPooler !== null) {
    throw new OneUrlConfigError(ONE_URL_MESSAGES.rebuildFailed);
  }
  const plan = { mode: 'one-url' as const } as Extract<OneUrlPlan, { mode: 'one-url' }>;
  hide(plan, 'ownerUrl', ownerUrl);
  hide(plan, 'adminUrl', raw);
  return plan;
}

const digest = (value: string): Buffer => createHash('sha256').update(value.trim(), 'utf8').digest();

/** The SHA-256 (64 lower-case hex) of an admin URL, as the start script carries it in ONE_URL_SOURCE_DIGEST_ENV. */
export function oneUrlSourceDigestHex(adminUrl: string): string {
  return digest(adminUrl).toString('hex');
}

/** SHA-256 of the admin URL this process was given (one-URL mode), for the production .env-file check. Never the URL. */
let sourceDigest: Buffer | null = null;

/** Security review of #493, L2: true once applyOneUrlEnv has run in this process (either mode). */
let swapApplied = false;

/**
 * True when `value` is the admin URL this process was started with (one-URL mode). It compares digests in constant time;
 * the URL itself is never kept. runtime-database-guard.ts uses it so that "production values in a .env file" stays refused
 * after PG_DATABASE_URL has been replaced.
 */
export function isOneUrlSourceValue(value: string | undefined | null): boolean {
  if (sourceDigest === null || typeof value !== 'string' || value.trim() === '') return false;
  return timingSafeEqual(digest(value), sourceDigest);
}

export interface AppliedOneUrl {
  readonly mode: OneUrlPlan['mode'];
  /** Set only in one-URL mode, and only when the caller asked for it (the migrate child). SECRET; non-enumerable. */
  readonly adminUrl?: string;
}

/**
 * Applies the plan to `env` IN PLACE. In one-URL mode PG_DATABASE_URL becomes the derived crewflow_owner URL, so every
 * reader downstream (the URL policy, the runtime guards, the boot gates, TypeORM, child processes) sees only crewflow_owner.
 * Only the migrate child sets `keepAdminUrl`, which returns the admin URL to it; nothing else ever gets that URL back.
 */
export function applyOneUrlEnv(env: Record<string, string | undefined>, options: { keepAdminUrl?: boolean } = {}): AppliedOneUrl {
  const plan = planOneUrl(env);
  const carried = env[ONE_URL_SOURCE_DIGEST_ENV];
  if (plan.mode !== 'one-url') {
    // L1: the start script already swapped PG_DATABASE_URL; it carries only the admin URL's digest. Accepted only as 64
    // lower-case hex beside a crewflow_owner URL (fail closed on anything else).
    if (carried !== undefined) {
      const current = present(env, URL_LABEL);
      const owner = current === undefined ? null : parseOrNull(current);
      if (!/^[0-9a-f]{64}$/.test(carried) || owner === null || owner.user !== OWNER_LOGIN) throw new OneUrlConfigError(ONE_URL_MESSAGES.sourceDigestMalformed);
      sourceDigest = Buffer.from(carried, 'hex');
    }
    swapApplied = true;
    return { mode: plan.mode };
  }
  // A digest beside the admin URL itself: the start script never sets that pair, so it is refused, not trusted.
  if (carried !== undefined) throw new OneUrlConfigError(ONE_URL_MESSAGES.sourceDigestMalformed);
  swapApplied = true;
  sourceDigest = digest(plan.adminUrl);
  env[URL_LABEL] = plan.ownerUrl;
  const applied = { mode: 'one-url' as const } as AppliedOneUrl;
  if (options.keepAdminUrl === true) hide(applied, 'adminUrl', plan.adminUrl);
  return applied;
}

/** The one value-free line a process prints when one-URL mode is active. */
export const ONE_URL_ACTIVE_LINE =
  'one-URL mode: PG_DATABASE_URL is your database admin login; this process connects only as crewflow_owner, with the password derived from APP_SECRET (values not shown).';

/**
 * Security review of #493, L2: the problem (fixed text) when THIS process resolves its own settings (`process.env`) while
 * PG_DATABASE_URL is still an admin login (one-URL mode) and applyOneUrlEnv has not run here, or null. This covers every
 * entrypoint that skips one-url-env (deploy-prepare.js, setup-db.js, migrate-workspace-schemas.js, the TypeORM CLI through
 * core.datasource.ts, a run outside Docker). pg-config.ts calls it from resolvePgEnvironment. Test databases (NODE_ENV=test
 * or DB_TARGET=test, never production) are exempt: their fixtures resolve a superuser URL on purpose. A plan that cannot
 * be made (a OneUrlConfigError) is a refusal too.
 */
export function oneUrlNotSwappedProblem(env: Record<string, string | undefined>, production: boolean): string | null {
  if (swapApplied) return null;
  if (!production && (env.NODE_ENV === 'test' || env.DB_TARGET === 'test')) return null;
  try {
    return planOneUrl(env).mode === 'one-url' ? ONE_URL_MESSAGES.notSwapped : null;
  } catch (error) {
    if (error instanceof OneUrlConfigError) return error.message;
    throw error;
  }
}

/** Test seam only: forgets the recorded digest and the swap flag. */
export function resetOneUrlStateForTests(): void {
  sourceDigest = null;
  swapApplied = false;
}
