import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

import { Injectable, Logger } from '@nestjs/common';

import type { AuthSecuritySnapshot } from '../../tenant/auth-context.interface';
import { EnvironmentService } from '../../environment/environment.service';
import type { SecurityVersionVector } from './security-version.service';
import { AuthCacheRedisClientProvider } from './auth-cache-redis-client.provider';
import { resolveAuthCacheMacKey } from '../../secret-encryption/keyring.util';

/**
 * P1E — the version-keyed Redis cache for `AuthSecuritySnapshotService.build()`'s own result.
 * PostgreSQL remains the sole authority; this is a read-through accelerator, gated behind
 * `AUTH_CONTEXT_CACHE_ENABLED` (default false: the one Redis cache kept off by the 1 Jan 2027 decision, review M-1 of #636 —
 * A-1, status-without-bump, snapshot fill; THREAT-MODEL.md "caches on by default" — every call here is a no-op miss when
 * the flag is off, see `isEnabled()`).
 *
 * THE CENTRAL DESIGN DECISION — the version vector is part of the cache KEY, never a field
 * compared after a GET:
 *
 *   key = crewflow:{env}:authctx:{org}:{sha256(sid)}:{workspaceId}:{sessionV}.{userV}.{roleV}.{membershipV}.{adminV}.{orgV}
 *
 * A security-relevant mutation (revoke, role-permission edit, membership suspend, platform-admin
 * grant/revoke, org config change — see P1D's `SecurityVersionVectors1786683000000`) bumps one of
 * those six numbers in the SAME transaction as the mutation. The OLD key is never explicitly
 * deleted and never needs to be — a request made after that mutation commits reads the CURRENT
 * version vector fresh (via `SecurityVersionService.readVector`, itself one cheap query, called
 * BEFORE any cache lookup) and therefore looks up a DIFFERENT key than the stale entry occupies.
 * The stale entry simply becomes unreachable; a bounded TTL reclaims it eventually, but nothing
 * about correctness depends on that TTL or on any explicit invalidation step firing. This is what
 * closes every race in the owner's own brief (§4.5) by construction rather than by careful
 * ordering of a delete-then-read:
 *   - Race A (revoke vs. cache-fill): the stale fill lands under the PRE-revoke version key; the
 *     next real request reads the POST-revoke version and looks up a different key — miss,
 *     rebuilt from Postgres. The stale entry is never read by anyone again.
 *   - Race B (permission change across replicas): identical reasoning — whichever version was
 *     current at read time is baked into the key that read used.
 *   - Race D (crash between commit and an explicit delete): there IS no explicit delete step to
 *     crash before — correctness never depends on one running.
 *   - Race E (a stale key reintroduced after the version moved): unreachable by any lookup that
 *     reads the version fresh first, which every real call site does.
 * Race C (Redis outage) is handled entirely by `AuthCacheRedisClientProvider`'s own bounded
 * timeouts plus this service's own try/catch: any failure here is just a miss, never an exception
 * that could fail the request.
 *
 * F-06 (Redis inside the trust boundary): every value carries an HMAC bound to the full cache key, so an entry written by anyone
 * who can write Redis but does not hold the MAC key — e.g. a forged `isPlatformAdmin: true` under the current version key —
 * fails verification and is treated as a plain miss (rebuilt from PostgreSQL), never trusted.
 *
 * Wave 2 lane A2 (key separation): the MAC key is its own purpose key — HKDF of the dedicated APP_AUTH_CACHE_HMAC_KEY when set,
 * otherwise HKDF of APP_SECRET with the `auth-cache-hmac` purpose label (keyring.util.ts `resolveAuthCacheMacKey`); it is never
 * a JWT or encryption key. Each entry records the key id (`k`). An entry under another key id (a rotation, or an entry from
 * before this change) is a quiet miss, so rotating the key costs one rebuild per session and nothing else.
 *
 * Caches only the minimum needed to reconstruct `AuthSecuritySnapshot` — never a raw cookie,
 * refresh token, password hash, provider token, MFA secret or any payroll/identity field outside
 * this snapshot's own already-narrow shape.
 */
export interface CachedSnapshotData {
  accountStatus: AuthSecuritySnapshot['accountStatus'];
  mustResetPassword: boolean;
  roles: string[];
  isPlatformAdmin: boolean;
  maintenanceModeEnabled: boolean;
  organisationSuspended: boolean;
  effectivePermissions: string[];
}

const TTL_SECONDS = 900; // bounded hygiene backstop only — see this file's own doc comment; correctness never depends on it.

@Injectable()
export class AuthContextCacheService {
  private readonly logger = new Logger(AuthContextCacheService.name);

  private readonly macKey: Buffer;
  private readonly macKeyId: string;

  constructor(
    private readonly env: EnvironmentService,
    private readonly redis: AuthCacheRedisClientProvider,
  ) {
    const resolved = resolveAuthCacheMacKey(String(this.env.get('APP_SECRET')), this.env.get('APP_AUTH_CACHE_HMAC_KEY'));
    this.macKey = resolved.key;
    this.macKeyId = resolved.keyId;
  }

  private mac(key: string, payload: string): string {
    return createHmac('sha256', this.macKey).update(key).update('\n').update(payload).digest('hex');
  }

  isEnabled(): boolean {
    return this.env.get('AUTH_CONTEXT_CACHE_ENABLED');
  }

  buildKey(params: { sid: string; organisationId: string; workspaceId: string | null; versions: SecurityVersionVector }): string {
    const env = this.env.get('NODE_ENV');
    const sidHash = createHash('sha256').update(params.sid).digest('hex');
    const v = params.versions;
    const versionPart = [
      v.sessionVersion ?? 'x',
      v.userVersion ?? 'x',
      v.rolePermissionVersion,
      v.workspaceMembershipVersion ?? 'x',
      v.platformAdminVersion,
      v.organisationVersion ?? 'x',
      // SC-03: overrides have no version column; their content fingerprint makes any override change a new key.
      v.permissionOverrideFingerprint,
      // §76a: which catalogue keys are role-wide has no version either; its content fingerprint makes any change a new key.
      v.roleWideCatalogueFingerprint,
    ].join('.');
    return `crewflow:${env}:authctx:${params.organisationId}:${sidHash}:${params.workspaceId ?? 'none'}:${versionPart}`;
  }

  /** Never throws — any Redis failure (timeout, disconnect, malformed payload) is treated as a plain miss. */
  async get(key: string): Promise<CachedSnapshotData | null> {
    if (!this.isEnabled()) return null;
    try {
      const raw = await this.redis.client.get(key);
      if (!raw) return null;
      const envelope = JSON.parse(raw) as { d?: string; m?: string; k?: string };
      if (typeof envelope.d !== 'string' || typeof envelope.m !== 'string') return null;
      // Written under another MAC key (rotation, or an entry from before key separation): a plain miss, not an integrity alarm.
      if (envelope.k !== this.macKeyId) return null;
      const expected = Buffer.from(this.mac(key, envelope.d), 'hex');
      const presented = Buffer.from(envelope.m, 'hex');
      if (presented.length !== expected.length || !timingSafeEqual(presented, expected)) {
        this.logger.warn('auth context cache entry failed integrity verification — ignored (rebuilt from PostgreSQL)');
        return null;
      }
      return JSON.parse(envelope.d) as CachedSnapshotData;
    } catch (error) {
      this.logger.debug(`auth context cache GET failed, treating as miss: ${(error as Error).message}`);
      return null;
    }
  }

  /** Best-effort — never throws, never delays the response the data is already being returned for. */
  async set(key: string, data: CachedSnapshotData): Promise<void> {
    if (!this.isEnabled()) return;
    try {
      const payload = JSON.stringify(data);
      await this.redis.client.set(key, JSON.stringify({ d: payload, m: this.mac(key, payload), k: this.macKeyId }), 'EX', TTL_SECONDS);
    } catch (error) {
      this.logger.debug(`auth context cache SET failed, continuing without caching: ${(error as Error).message}`);
    }
  }
}
