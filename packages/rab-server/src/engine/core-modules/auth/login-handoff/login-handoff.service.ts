import { HttpException, HttpStatus, Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import { DataSource } from 'typeorm';

import { AuditAction, AuditService } from '../../audit/audit.service';
import { EnvironmentService } from '../../environment/environment.service';
import { AuthContext } from '../../tenant/auth-context.interface';
import { TenantContextService } from '../../tenant/tenant-context.service';
import { WorkspaceHostResolverService } from '../../workspace-host/workspace-host-resolver.service';
import { WorkspaceHostContext } from '../../workspace-host/workspace-host.types';
import { AuthService, LoginResult, RequestMeta } from '../services/auth.service';
import { RefreshTokenService } from '../token/services/refresh-token.service';
import { isWellFormedWebSessionToken } from '../constants/web-session-cookie.constants';
import { SessionValidityService } from '../services/session-validity.service';

const TOKEN_PREFIX = 'lho_';
/** Uniform refusal for every exchange failure (unknown, used, expired, wrong host, revoked source, changed account). */
const HANDOFF_INVALID = { code: 'LOGIN_HANDOFF_INVALID', message: 'This sign-in link has expired. Please sign in again.' } as const;

/**
 * The web-session cookies this browser presented on the target host (H142 b), and whether one of the session cookie names
 * came more than once (CF-14 cookie tossing: the cookie parser keeps only the first copy, so a planted second copy could
 * hide the real session from the H142 check). Built by the controller from the raw Cookie header; decided on here.
 */
export interface PresentedWebSessions {
  readonly tokens: readonly string[];
  readonly duplicated: boolean;
}

const NONE_PRESENTED: PresentedWebSessions = { tokens: [], duplicated: false };

/**
 * H142 (b2): the refusal after which every session the browser presented on this host has been ended. The HTTP answer is
 * byte-for-byte the uniform refusal (same status, same body); the type only tells the controller to also clear the auth
 * cookies, so the browser lands on the sign-in page signed out.
 */
export class LoginHandoffRefusedSignedOutException extends UnauthorizedException {
  constructor() {
    super(HANDOFF_INVALID);
  }
}

interface ConsumedHandoff {
  organisation_id: string;
  user_id: string;
  workspace_id: string;
  application_target: string;
  auth_provider: 'password' | 'google' | 'microsoft';
  source_session_id: string;
}

/**
 * Wave 4 lane MFA × wave 3 lane H — cross-host LOGIN HANDOFF.
 *
 *   default host (APP_URL, e.g. 127.0.0.1:5173)            the user's workspace host (<label>.<base>)
 *   ────────────────────────────────────────────            ───────────────────────────────────────────
 *   sign-in (password / OAuth, MFA already passed)
 *   → host-only session S on the default host
 *   POST /auth/login-handoff  (session S, trusted Origin)
 *     • target = S's OWN workspace (no workspace parameter, no picker)
 *     • canonical origin from the registry-confirmed DB label + env (lane H resolver), never from the request
 *     • 256-bit token, only its SHA-256 stored (core.login_handoff_create, TTL ≤ 15 minutes (900 s), ≤ 5 live per user)
 *   ← { redirectUrl: <canonical origin>/auth/handoff#t=<token> }    (token in the FRAGMENT: never sent to a server,
 *                                                                   never in a Referer, never in an access log)
 *                                                            landing page strips the fragment at once (replaceState)
 *                                                            POST /auth/login-handoff/exchange {token} (JSON, trusted Origin)
 *                                                              • audience = THIS request's registry-resolved host label
 *                                                                (Host / trusted X-Forwarded-Host / Origin — never the body)
 *                                                              • core.login_handoff_consume burns it (single use, even on
 *                                                                failure), checks label, workspace READY/routable, org not
 *                                                                suspended, user active + unchanged security version, S live,
 *                                                                and ENDS S in that same transaction (item 16: one exchange
 *                                                                per source session; parallel exchanges of hand-overs minted
 *                                                                from S get the uniform refusal)
 *                                                              • NEW session (fresh id + credential: no fixation); any
 *                                                                session cookie this host presented is superseded; S revoked
 *                                                            ← host-only __Host-/legacy cookies per A2's policy
 *
 * Users without a routable workspace (platform administrators, members mid-onboarding) simply stay on the default host.
 * Only `manager_web` sessions are ever handed off; the mobile apps never are.
 */
@Injectable()
export class LoginHandoffService {
  private readonly logger = new Logger(LoginHandoffService.name);

  constructor(
    private readonly env: EnvironmentService,
    private readonly dataSource: DataSource,
    private readonly tenantContext: TenantContextService,
    private readonly hosts: WorkspaceHostResolverService,
    private readonly authService: AuthService,
    private readonly refreshTokens: RefreshTokenService,
    private readonly audit: AuditService,
    private readonly sessionValidity: SessionValidityService,
  ) {}

  get enabled(): boolean {
    return this.env.get('AUTH_LOGIN_HANDOFF_ENABLED') === true && this.hosts.isRoutingEnabled();
  }

  static isWellFormedToken(token: unknown): token is string {
    return typeof token === 'string' && token.length === TOKEN_PREFIX.length + 43 && token.startsWith(TOKEN_PREFIX) && /^[A-Za-z0-9_-]+$/.test(token.slice(TOKEN_PREFIX.length));
  }

  /**
   * The user of a presented web session when it is LIVE (same lookup and read-only liveness check as every
   * cookie-authenticated request: core.auth_find_session_by_web_token_hash, then SessionValidityService, never bumping the
   * idle clock), else null (malformed, unknown, revoked, idle- or absolutely expired). Any other error propagates: the
   * exchange then fails and issues nothing (fail closed).
   */
  private async liveSessionUserId(raw: string): Promise<string | null> {
    if (!isWellFormedWebSessionToken(raw)) return null;
    const [found] = await this.dataSource.query<Array<{ sessionId: string; userId: string; organisationId: string; absoluteExpiresAt: Date | null }>>(
      'SELECT * FROM core.auth_find_session_by_web_token_hash($1)',
      [createHash('sha256').update(raw).digest('hex')],
    );
    if (!found) return null;
    // Kept on purpose (review I-1, 2026-12-28): this is the only check of the session ROW's own absolute deadline;
    // assertActiveReadOnly below checks the refresh-token FAMILY's (equal by construction, but a separate column), and it
    // is not redundant under app/DB clock skew. Removing it is a behaviour change, so it stays unless the owner decides.
    if (found.absoluteExpiresAt && new Date(found.absoluteExpiresAt).getTime() <= Date.now()) return null;
    const ctx: AuthContext = { organisationId: found.organisationId, workspaceId: null, userId: found.userId, role: '' };
    try {
      await this.tenantContext.runInTenantContext(ctx, (manager) =>
        this.sessionValidity.assertActiveReadOnly(manager, { userId: found.userId, organisationId: found.organisationId, sid: found.sessionId }),
      );
    } catch (error) {
      if (error instanceof UnauthorizedException) return null;
      throw error;
    }
    return found.userId;
  }

  private hash(token: string): string {
    return createHash('sha256').update(token).digest('hex');
  }

  /**
   * Source side. Returns `{ redirectUrl: null }` whenever the user should simply stay where they are (feature off, no
   * routable workspace, already on their own workspace host, Admin Inspect, not a web session) — never an error, so the
   * front can call it after every sign-in.
   */
  async create(ctx: AuthContext, requestHost: WorkspaceHostContext | undefined): Promise<{ redirectUrl: string | null; expiresAt: string | null }> {
    const stay = { redirectUrl: null, expiresAt: null };
    if (!this.enabled || ctx.inspectedBy || !ctx.sessionId || !ctx.workspaceId || ctx.applicationTarget !== 'manager_web') return stay;
    if (requestHost?.kind === 'workspace' && requestHost.workspaceId === ctx.workspaceId) return stay;
    const canonicalOrigin = await this.hosts.canonicalOriginForWorkspace(ctx);
    if (!canonicalOrigin) return stay;

    const token = `${TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
    const ttl = this.env.get('AUTH_LOGIN_HANDOFF_TTL_SECONDS');
    let created: { audience_label: string; expires_at: Date } | undefined;
    try {
      created = await this.tenantContext.runInTenantContext(ctx, async (manager) => {
        const rows = await manager.query<Array<{ handoff_id: string; audience_label: string; expires_at: Date }>>(
          'SELECT * FROM core.login_handoff_create($1::uuid, $2::text, $3::integer)',
          [ctx.sessionId, this.hash(token), ttl],
        );
        const row = rows[0];
        if (!row) return undefined;
        // The DB's audience must be exactly the workspace the registry-confirmed canonical origin names.
        if (this.hosts.canonicalOriginFor(row.audience_label) !== canonicalOrigin) throw new Error('login handoff audience does not match the canonical workspace origin');
        await this.audit.record(manager, ctx, AuditAction.LOGIN_HANDOFF_CREATED, { targetUserId: ctx.userId, metadata: { expiresInSeconds: ttl } });
        return row;
      });
    } catch (error) {
      if ((error as { code?: string })?.code === 'CWH01') {
        throw new HttpException({ statusCode: HttpStatus.TOO_MANY_REQUESTS, code: 'LOGIN_HANDOFF_RATE_LIMITED', message: 'Please wait a moment and try again.', retryAfter: 60 }, HttpStatus.TOO_MANY_REQUESTS);
      }
      throw error;
    }
    if (!created) return stay;
    return { redirectUrl: `${canonicalOrigin}/auth/handoff#t=${token}`, expiresAt: new Date(created.expires_at).toISOString() };
  }

  /** Target side. Burns the handoff and issues a brand-new host-only session for THIS workspace host. */
  /**
   * `presented`: the web-session cookies this browser presented on this (host-only) workspace host. A duplicated session
   * cookie name is refused first, with the uniform 401 and BEFORE consume (the token is not burned), the same way the
   * guard refuses it (CF-14, jwt-auth.guard.ts): otherwise a tossed copy could blind the H142 check below.
   * H142, owner decision (b2) 2026-12-31 04:45 UTC: "refuse, issue nothing, and end the sessions the browser presented".
   * When one of them is a LIVE session of a DIFFERENT user, the hand-over is refused with the uniform 401 (the token is
   * already burned), nothing is issued, and EVERY presented session is ended (the same supersede path the accepted
   * hand-over uses); the controller then clears the auth cookies, so the browser lands on sign-in, signed out, never
   * continuing as anyone. That closes both readings the server cannot tell apart: the same-organisation LD-3 residual (a
   * colleague's link swapping the victim into the colleague's account) and a planted session of another user surviving
   * the victim's own hand-over. SECURITY TRADE-OFF (LD-3 in THREAT-MODEL): a member of that workspace can sign a user out
   * of that host by sending them a fresh link of their own (forced logout, no impersonation).
   */
  async exchange(token: unknown, requestHost: WorkspaceHostContext | undefined, meta: RequestMeta, presented: PresentedWebSessions = NONE_PRESENTED): Promise<LoginResult> {
    if (!this.enabled) throw new UnauthorizedException(HANDOFF_INVALID);
    // Audience comes ONLY from the request's own, registry-resolved workspace host — never from the body.
    if (requestHost?.kind !== 'workspace' || !LoginHandoffService.isWellFormedToken(token)) throw new UnauthorizedException(HANDOFF_INVALID);
    if (presented.duplicated) {
      this.logger.warn('login_handoff_exchange_refused reason=duplicate_session_cookie');
      throw new UnauthorizedException(HANDOFF_INVALID);
    }
    const [row] = await this.dataSource.query<ConsumedHandoff[]>('SELECT * FROM core.login_handoff_consume($1::text, $2::text)', [this.hash(token), requestHost.canonicalLabel]);
    if (!row) {
      this.logger.warn(`login_handoff_exchange_refused host_kind=${requestHost.kind}`);
      throw new UnauthorizedException(HANDOFF_INVALID);
    }
    // From here the source session is already ended in the database: core.login_handoff_consume revoked its row and its
    // refresh tokens in the transaction that burned the token (item 16, LoginHandoffSingleExchange1786725160000). Every
    // exit below therefore runs the rest of the revoke path (revokeFamily: push devices, the cached cookie lookups after
    // commit; a no-op on the rows themselves). On a refusal or a crash that is best effort and never masks the original
    // error; after a successful hand-over it is unchanged (its failure fails the request, as before).
    let result: LoginResult;
    try {
      result = await this.exchangeConsumed(row, requestHost, meta, presented);
    } catch (error) {
      try {
        await this.endSourceSession(row);
      } catch (endError) {
        this.logger.warn(`login_handoff_source_end_failed reason=${String((endError as { name?: unknown } | null)?.name)}`);
      }
      throw error;
    }
    await this.endSourceSession(row);
    return result;
  }

  /** The rest of the revoke path for the hand-over's source session (see exchange). */
  private async endSourceSession(row: ConsumedHandoff): Promise<void> {
    const ctx: AuthContext = { organisationId: row.organisation_id, workspaceId: row.workspace_id, userId: row.user_id, role: '' };
    await this.tenantContext.runInTenantContext(ctx, (manager) => this.refreshTokens.revokeFamily(manager, row.source_session_id, 'login_handoff'));
  }

  /** Everything after a successful consume: the audience re-check, H142 (b2), then the new session. */
  private async exchangeConsumed(row: ConsumedHandoff, requestHost: Extract<WorkspaceHostContext, { kind: 'workspace' }>, meta: RequestMeta, presented: PresentedWebSessions): Promise<LoginResult> {
    if (row.workspace_id !== requestHost.workspaceId || row.application_target !== 'manager_web') {
      this.logger.warn(`login_handoff_exchange_refused host_kind=${requestHost.kind}`);
      throw new UnauthorizedException(HANDOFF_INVALID);
    }
    for (const presentedToken of presented.tokens) {
      const holder = await this.liveSessionUserId(presentedToken);
      if (holder !== null && holder !== row.user_id) {
        // H142 (b2): refused, and every presented session is ended (best effort per session, like the supersede after an
        // accepted hand-over; the refusal and the cookie clear happen either way, and nothing is ever issued).
        this.logger.warn('login_handoff_exchange_refused reason=another_user_signed_in_on_host');
        for (const end of presented.tokens) {
          try {
            await this.authService.revokeSupersededWebSession(end);
          } catch (error) {
            this.logger.warn(`login_handoff_refusal_revoke_failed reason=${String((error as { name?: unknown } | null)?.name)}`);
          }
        }
        throw new LoginHandoffRefusedSignedOutException();
      }
    }
    // The source-host session has done its job; exchange() finishes ending it after this returns.
    return this.authService.issueHandedOffSession(
      { organisationId: row.organisation_id, userId: row.user_id, workspaceId: row.workspace_id, authProvider: row.auth_provider, sourceSessionId: row.source_session_id },
      meta,
    );
  }
}
