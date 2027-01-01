import { Body, Controller, ForbiddenException, HttpCode, HttpStatus, Logger, Post, Req, Res, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { IsString, MaxLength } from 'class-validator';
import { Response } from 'express';

import { AuthUser } from '../../../decorators/auth-user.decorator';
import { resolveClientIp } from '../../../utils/client-ip.util';
import { EnvironmentService } from '../../environment/environment.service';
import { AuthContext } from '../../tenant/auth-context.interface';
import { RateLimitRequired } from '../../throttler/rab-throttler.guard';
import { WorkspaceHostRequest } from '../../workspace-host/workspace-host.types';
import {
  authCookieModeFromEnv,
  authCookieName,
  authCookieSetOptions,
  clearAuthCookies,
  clearLegacyAuthCookieIfPresent,
  countCookieOccurrences,
  legacyAuthCookieName,
  presentedWebSessionTokens,
} from '../constants/auth-cookie-policy';
import { CredentialRequestProvenanceGuard } from '../guards/credential-request-provenance.guard';
import { AuthenticatedRequest, JwtAuthGuard } from '../guards/jwt-auth.guard';
import { ManagerApplication } from '../guards/manager-application.decorator';
import { AuthService, LoginResult } from '../services/auth.service';
import { LoginHandoffRefusedSignedOutException, LoginHandoffService, PresentedWebSessions } from './login-handoff.service';

export class LoginHandoffExchangeDto {
  @IsString()
  @MaxLength(128)
  token!: string;
}

const HANDOFF_THROTTLE = { default: { limit: 20, ttl: 60_000 } };

/**
 * Wave 4 lane MFA — cross-host login handoff transport (see `LoginHandoffService` for the full flow). Both routes
 * refuse an untrusted or missing `Origin` (login CSRF / cross-site exchange). The exchange route is JSON-only and
 * pre-auth; its only credential is the single-use token in the body, and its audience is the request's own workspace
 * host, never a field.
 */
@Controller('rest/v1/auth/login-handoff')
export class LoginHandoffController {
  private readonly logger = new Logger(LoginHandoffController.name);

  constructor(
    private readonly handoffs: LoginHandoffService,
    private readonly authService: AuthService,
    private readonly env: EnvironmentService,
  ) {}

  @Post()
  @HttpCode(HttpStatus.OK)
  @ManagerApplication()
  @UseGuards(JwtAuthGuard)
  @Throttle(HANDOFF_THROTTLE)
  @RateLimitRequired()
  create(@AuthUser() ctx: AuthContext, @Req() req: AuthenticatedRequest & WorkspaceHostRequest) {
    this.assertTrustedOrigin(req);
    return this.handoffs.create(ctx, req.workspaceHost);
  }

  // BUG-002 (login-parity L2, owner L9): the "Continue as …?" peek route is gone; the landing page exchanges the token
  // silently on arrival, like Twenty. There is no other pre-auth read of a hand-over token.

  @Post('exchange')
  @HttpCode(HttpStatus.OK)
  @Throttle(HANDOFF_THROTTLE)
  @RateLimitRequired()
  @UseGuards(CredentialRequestProvenanceGuard)
  async exchange(@Body() dto: LoginHandoffExchangeDto, @Req() req: AuthenticatedRequest & WorkspaceHostRequest, @Res({ passthrough: true }) res: Response) {
    this.assertTrustedOrigin(req);
    const mode = authCookieModeFromEnv(this.env);
    // Every session cookie name a credential can arrive under here: this mode's, plus the legacy one in host mode (it is
    // read for supersede). Either name sent twice is a tossed copy (CF-14); the service refuses it before consume.
    const sessionCookieNames = mode.hostPrefix ? [authCookieName('session', mode), legacyAuthCookieName('session')] : [authCookieName('session', mode)];
    const presented: PresentedWebSessions = {
      tokens: presentedWebSessionTokens(req, mode),
      duplicated: sessionCookieNames.some((name) => countCookieOccurrences(req.headers.cookie, name) > 1),
    };
    // H142 (b2): the service refuses (uniform 401) when one of these is a live session of a different user, and has then
    // ended every presented session; this side only removes the browser's copy of the auth cookies (the names /auth/logout clears),
    // so the browser is signed out. The response body and status are the uniform refusal's.
    let result: LoginResult;
    try {
      result = await this.handoffs.exchange(dto.token, req.workspaceHost, { ip: resolveClientIp(req, this.env.trustedProxyCidrs), userAgent: req.headers['user-agent'] }, presented);
    } catch (error) {
      if (error instanceof LoginHandoffRefusedSignedOutException) clearAuthCookies(res, mode);
      throw error;
    }
    // Session fixation: whatever session cookie THIS host already presented is ended; the browser only keeps the new one.
    // After (b2), only the same user's session (or a dead one) can reach this point.
    for (const presentedToken of presented.tokens) {
      try {
        await this.authService.revokeSupersededWebSession(presentedToken);
      } catch (error) {
        this.logger.warn(`supersede_previous_session_failed reason=${(error as Error).name}`);
      }
    }
    res.cookie(authCookieName('refresh', mode), result.refreshToken, authCookieSetOptions('refresh', mode, Math.max(0, result.refreshExpiresAt.getTime() - Date.now())));
    clearLegacyAuthCookieIfPresent(req, res, 'refresh', mode);
    if (result.webSessionToken) {
      res.cookie(authCookieName('session', mode), result.webSessionToken, authCookieSetOptions('session', mode, Math.max(0, result.sessionExpiresAt.getTime() - Date.now())));
      clearLegacyAuthCookieIfPresent(req, res, 'session', mode);
    }
    // No token, id or credential in the body — the session lives only in the HttpOnly cookies.
    return { mustResetPassword: result.mustResetPassword, sessionExpiresAt: result.sessionExpiresAt.toISOString() };
  }

  private assertTrustedOrigin(req: AuthenticatedRequest): void {
    if (!this.env.isTrustedOrigin(req.headers.origin)) throw new ForbiddenException('Untrusted origin.');
  }
}
