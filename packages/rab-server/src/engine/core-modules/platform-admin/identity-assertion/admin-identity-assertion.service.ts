import { ForbiddenException, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { createPublicKey, type JsonWebKey } from 'node:crypto';

import { EnvironmentService } from '../../environment/environment.service';
import { TenantContextService } from '../../tenant/tenant-context.service';
import { isProductionRuntime } from '../../throttler/rate-limit-bypass';
import { ADMIN_IDENTITY_ASSERTION_VARIABLES, AdminIdentityAssertionConfig, readAdminIdentityAssertionConfig } from './admin-identity-assertion.config';

/**
 * Admin sign-in like Twenty, PR 7 (doc row 12): the optional platform-admin identity proxy (for example Cloudflare Access).
 *
 * Off by default (no PLATFORM_ADMIN_IDENTITY_ASSERTION_* set): `check` returns 'not_required' at once and nothing else
 * changes. On: every authenticated request whose actor is a platform admin must carry, in the configured header, a JWT
 *   - signed by a key published at the JWKS URL (RS256 with an RSA key, ES256 with a P-256 key; nothing else, and never a
 *     shared-secret algorithm, which would let anyone holding the PUBLIC key sign);
 *   - with exactly the configured issuer, the configured audience among its `aud`, an `exp` in the future and any `nbf`
 *     not in the future;
 *   - whose `email` is the admin's own email (case-insensitive), read from PostgreSQL, never from the token or the client.
 * Anything else is refused. Fail closed: keys that cannot be fetched, a database error, or a configuration that is not
 * usable refuse the request (503 / 403), never let it through.
 *
 * Behaviour modelled on Twenty (read, not copied; AGPL): server-admin-identity-assertion.service.ts:41-171 (the check and
 * its refusal reasons), :173-279 (the key cache: unknown key id refetches, at most one fetch at a time, no redirects, a
 * timeout), constants/ (RS256/ES256 only, 5 s fetch timeout, keys used for at most 1 h, at most one refetch per 10 s), and
 * the call site access-token.service.ts:195-203 (every authenticated request, after the session is resolved). Differences:
 * Crewflow gates on "the actor is a platform admin" (Twenty: "the request is in the server-admin workspace"), answers
 * 503 rather than a refusal when no usable key set could be fetched, and pins each key to the one algorithm its type
 * allows. Cloudflare's own guidance for the same check:
 * developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/
 * (iss = team domain, aud contains the AUD tag, exp in the future, nbf not in the future, RS256).
 *
 * Layer note (CLAUDE.md five layers): the assertion is a property of the HTTP request, so it is checked where the request
 * is: JwtAuthGuard (every authenticated route, including the realtime stream) records the verdict on the AuthContext, and
 * PlatformAdminGuard requires that verdict again on every Admin Panel route. Jobs and CLIs have no request and no proxy in
 * front of them; they keep their existing service-layer platform-admin checks (security trade-off in THREAT-MODEL.md).
 */
export type AdminIdentityAssertionVerdict = 'not_required' | 'verified';

export type AdminIdentityAssertionRefusalReason =
  | 'CONFIGURATION_UNUSABLE'
  | 'ASSERTION_MISSING'
  | 'ASSERTION_MALFORMED'
  | 'SIGNING_KEY_UNKNOWN'
  | 'ASSERTION_INVALID'
  | 'EMAIL_MISSING'
  | 'EMAIL_MISMATCH';

/** Keys are used for at most this long after a successful fetch. */
export const ADMIN_ASSERTION_KEYS_MAX_AGE_MS = 60 * 60 * 1000;
/** At most one fetch attempt per this interval, whatever the requests ask for (no fetch storm on garbage key ids). */
export const ADMIN_ASSERTION_KEYS_MIN_REFETCH_MS = 10 * 1000;
export const ADMIN_ASSERTION_KEYS_FETCH_TIMEOUT_MS = 5 * 1000;
/** A key set larger than this is refused (a JWKS is a few KB). */
export const ADMIN_ASSERTION_KEYS_MAX_BYTES = 256 * 1024;
/** An assertion longer than this is refused before any parsing (Cloudflare's are about 1 KB). */
export const ADMIN_ASSERTION_MAX_LENGTH = 16 * 1024;

type KeyAlgorithm = 'RS256' | 'ES256';
interface SigningKey {
  pem: string;
  algorithm: KeyAlgorithm;
}

interface ActorFacts {
  userId: string;
  organisationId: string | null;
  isPlatformAdmin: boolean;
}

/** One body for every refusal, so the answer never tells a caller which check failed. */
export const ADMIN_IDENTITY_ASSERTION_REQUIRED_BODY = {
  code: 'ADMIN_IDENTITY_ASSERTION_REQUIRED',
  message: 'Platform administration is only available through your organisation’s identity proxy. Sign in through it and try again.',
} as const;

export const ADMIN_IDENTITY_ASSERTION_UNAVAILABLE_BODY = {
  code: 'AUTH_UNAVAILABLE',
  message: 'Sign-in could not be checked right now. Try again in a moment.',
} as const;

@Injectable()
export class AdminIdentityAssertionService {
  private readonly logger = new Logger(AdminIdentityAssertionService.name);
  private readonly jwt = new JwtService();
  private configurationKey: string | undefined;
  private configurationValue: ReturnType<typeof readAdminIdentityAssertionConfig> = { state: 'off' };

  private keysById = new Map<string, SigningKey>();
  private keysFetchedAt: number | undefined;
  private fetchAttemptedAt: number | undefined;
  private inflight: Promise<void> | undefined;

  constructor(
    private readonly env: EnvironmentService,
    private readonly tenantContext: TenantContextService,
  ) {}

  /**
   * Read through EnvironmentService on every call (four lookups) and re-derived only when a value changes, which in a
   * running process is never: the environment is fixed at boot, where env.validation.ts already refused a partial or
   * unusable set. A change (tests) also drops the cached keys, so keys from one JWKS URL are never used for another.
   */
  private get configuration(): ReturnType<typeof readAdminIdentityAssertionConfig> {
    const values = ADMIN_IDENTITY_ASSERTION_VARIABLES.map((name) => this.env.get(name));
    const key = JSON.stringify(values);
    if (key !== this.configurationKey) {
      this.configurationKey = key;
      this.configurationValue = readAdminIdentityAssertionConfig(
        Object.fromEntries(ADMIN_IDENTITY_ASSERTION_VARIABLES.map((name, index) => [name, values[index]])),
        isProductionRuntime(process.env),
      );
      this.keysById = new Map();
      this.keysFetchedAt = undefined;
      this.fetchAttemptedAt = undefined;
    }
    return this.configurationValue;
  }

  /** True when the option is configured (or configured unusably, which refuses every platform-admin request). */
  get enabled(): boolean {
    return this.configuration.state !== 'off';
  }

  /**
   * The verdict for one request. Throws 403 ADMIN_IDENTITY_ASSERTION_REQUIRED for every refusal, 503 AUTH_UNAVAILABLE when
   * the check could not be completed (keys unavailable, database error). Never returns 'verified' without every check.
   */
  async check(headers: Record<string, string | string[] | undefined>, actor: ActorFacts): Promise<AdminIdentityAssertionVerdict> {
    const configuration = this.configuration;
    if (configuration.state === 'off') return 'not_required';
    if (!actor.isPlatformAdmin) return 'not_required';
    if (configuration.state !== 'on') return this.refuse('CONFIGURATION_UNUSABLE', actor);
    const config = configuration.config;

    const raw = headers[config.header];
    // A repeated header arrives as an array or a comma-joined string; neither is one assertion.
    if (raw === undefined || raw === '') return this.refuse('ASSERTION_MISSING', actor);
    if (typeof raw !== 'string' || raw.length > ADMIN_ASSERTION_MAX_LENGTH) return this.refuse('ASSERTION_MALFORMED', actor);
    const assertion = raw.trim();
    const keyId = keyIdOf(assertion);
    if (keyId === null) return this.refuse('ASSERTION_MALFORMED', actor);

    const key = await this.signingKey(keyId, config);
    if (!key) return this.refuse('SIGNING_KEY_UNKNOWN', actor);

    let payload: Record<string, unknown>;
    try {
      payload = this.jwt.verify<Record<string, unknown>>(assertion, {
        publicKey: key.pem,
        algorithms: [key.algorithm],
        issuer: config.issuer,
        audience: config.audience,
      });
    } catch (error) {
      return this.refuse('ASSERTION_INVALID', actor, error instanceof Error ? error.name : 'error');
    }
    // jsonwebtoken checks `exp` only when present: an assertion without one would never expire.
    if (typeof payload?.exp !== 'number') return this.refuse('ASSERTION_INVALID', actor, 'no exp');
    const email = payload.email;
    if (typeof email !== 'string' || email.trim() === '') return this.refuse('EMAIL_MISSING', actor);

    const adminEmail = await this.adminEmail(actor);
    if (!adminEmail || foldEmail(adminEmail) !== foldEmail(email)) return this.refuse('EMAIL_MISMATCH', actor);
    return 'verified';
  }

  private refuse(reason: AdminIdentityAssertionRefusalReason, actor: ActorFacts, detail?: string): never {
    // Names and ids only: never the assertion, the email or a key.
    this.logger.warn(`Platform-admin identity assertion refused: reason=${reason}${detail ? ` detail=${detail}` : ''} userId=${actor.userId}`);
    throw new ForbiddenException(ADMIN_IDENTITY_ASSERTION_REQUIRED_BODY);
  }

  private async adminEmail(actor: ActorFacts): Promise<string | null> {
    try {
      return await this.tenantContext.runInTenantContext(
        { organisationId: actor.organisationId, workspaceId: null, userId: actor.userId, role: '' },
        async (manager) => {
          const [row] = await manager.query<Array<{ email: string }>>('SELECT email::text AS email FROM core."user" WHERE id = $1 AND deleted_at IS NULL', [actor.userId]);
          return row?.email ?? null;
        },
      );
    } catch (error) {
      this.logger.error(`Platform-admin identity assertion: the admin's email could not be read (request refused, 503): ${(error as Error)?.name ?? 'error'}`);
      throw new ServiceUnavailableException(ADMIN_IDENTITY_ASSERTION_UNAVAILABLE_BODY);
    }
  }

  /**
   * The key for `keyId`, from a key set fetched at most ADMIN_ASSERTION_KEYS_MAX_AGE_MS ago. An unknown key id, or keys
   * that are too old, trigger one fetch (shared by every concurrent request, and at most one per
   * ADMIN_ASSERTION_KEYS_MIN_REFETCH_MS). Returns undefined for a key id the current set does not have (403); throws 503
   * when there is no usable key set at all (never fetched, or too old and the refetch failed).
   */
  private async signingKey(keyId: string, config: AdminIdentityAssertionConfig): Promise<SigningKey | undefined> {
    const fresh = () => this.keysFetchedAt !== undefined && Date.now() - this.keysFetchedAt <= ADMIN_ASSERTION_KEYS_MAX_AGE_MS;
    if (fresh() && this.keysById.has(keyId)) return this.keysById.get(keyId);

    const mayFetch = this.fetchAttemptedAt === undefined || Date.now() - this.fetchAttemptedAt > ADMIN_ASSERTION_KEYS_MIN_REFETCH_MS;
    if (mayFetch && !this.inflight) {
      this.inflight = this.fetchKeys(config.jwksUrl).finally(() => {
        this.inflight = undefined;
      });
    }
    if (this.inflight) await this.inflight;

    if (!fresh()) throw new ServiceUnavailableException(ADMIN_IDENTITY_ASSERTION_UNAVAILABLE_BODY);
    return this.keysById.get(keyId);
  }

  private async fetchKeys(url: string): Promise<void> {
    this.fetchAttemptedAt = Date.now();
    try {
      const response = await fetch(url, {
        redirect: 'error',
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(ADMIN_ASSERTION_KEYS_FETCH_TIMEOUT_MS),
      });
      if (!response.ok) throw new Error(`status ${response.status}`);
      const text = await response.text();
      if (text.length > ADMIN_ASSERTION_KEYS_MAX_BYTES) throw new Error('key set too large');
      const keys = parseSigningKeys(JSON.parse(text));
      if (keys.size === 0) throw new Error('no usable keys');
      // Keys fetched for a URL that is no longer the configured one are dropped, never used.
      if (this.configurationValue.state !== 'on' || this.configurationValue.config.jwksUrl !== url) return;
      this.keysById = keys;
      this.keysFetchedAt = Date.now();
    } catch (error) {
      // The previous keys stay until they are too old; after that every platform-admin request gets 503.
      this.logger.error(`Platform-admin identity assertion: the signing keys could not be fetched: ${(error as Error)?.message ?? 'error'}`);
    }
  }
}

/** The `kid` from the JWT header, or null when the token is not a three-part JWT with a string kid. Not a trust decision. */
function keyIdOf(assertion: string): string | null {
  const parts = assertion.split('.');
  if (parts.length !== 3 || parts.some((part) => !/^[A-Za-z0-9_-]+$/.test(part))) return null;
  try {
    const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8')) as { kid?: unknown };
    return typeof header?.kid === 'string' && header.kid.length > 0 && header.kid.length <= 256 ? header.kid : null;
  } catch {
    return null;
  }
}

/**
 * A JWKS (`{ keys: [...] }`) to usable verification keys by `kid`. A key that is not an RSA or P-256 EC public signing key
 * is skipped, so one odd entry never discards the rest; a private key (`d` present) is skipped too.
 */
export function parseSigningKeys(document: unknown): Map<string, SigningKey> {
  const result = new Map<string, SigningKey>();
  const keys = (document as { keys?: unknown })?.keys;
  if (!Array.isArray(keys)) return result;
  for (const entry of keys) {
    if (!entry || typeof entry !== 'object') continue;
    const jwk = entry as Record<string, unknown>;
    if (typeof jwk.kid !== 'string' || jwk.kid === '' || 'd' in jwk) continue;
    if (jwk.use !== undefined && jwk.use !== 'sig') continue;
    let algorithm: KeyAlgorithm;
    let material: JsonWebKey;
    if (jwk.kty === 'RSA' && typeof jwk.n === 'string' && typeof jwk.e === 'string') {
      algorithm = 'RS256';
      material = { kty: 'RSA', n: jwk.n, e: jwk.e };
    } else if (jwk.kty === 'EC' && jwk.crv === 'P-256' && typeof jwk.x === 'string' && typeof jwk.y === 'string') {
      algorithm = 'ES256';
      material = { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y };
    } else {
      continue;
    }
    if (jwk.alg !== undefined && jwk.alg !== algorithm) continue;
    try {
      const publicKey = createPublicKey({ key: material, format: 'jwk' });
      // An RSA key shorter than 2048 bits (or a garbled modulus Node still accepts) is not a usable signing key.
      if (algorithm === 'RS256' && (publicKey.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) continue;
      const pem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
      result.set(jwk.kid, { pem, algorithm });
    } catch {
      continue;
    }
  }
  return result;
}

function foldEmail(value: string): string {
  return value.trim().toLowerCase();
}
