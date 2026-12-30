import { Body, Controller, Get, HttpCode, HttpStatus, NotFoundException, Post, Req, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { Request } from 'express';

import { CredentialRequestProvenanceGuard } from '../../../../engine/core-modules/auth/guards/credential-request-provenance.guard';
import { EnvironmentService } from '../../../../engine/core-modules/environment/environment.service';
import { RateLimitRequired } from '../../../../engine/core-modules/throttler/rab-throttler.guard';
import { resolveClientIp } from '../../../../engine/utils/client-ip.util';
import { FirstRunSignUpDto } from '../dto/first-run.dto';
import { FirstRunService } from '../services/first-run.service';

/** The sign-up: the same per-IP route throttle as the invitation acceptance; the service adds the Redis per-IP bucket. */
const SIGN_UP_THROTTLE = { default: { limit: 5, ttl: 60_000 } };
/** The status read the web page makes on load. */
const STATUS_THROTTLE = { default: { limit: 30, ttl: 60_000 } };

/**
 * Public (pre-authentication) first-run route, owner decision H66/H90 (a). A transport adapter only: every rule is in
 * FirstRunService. Neither endpoint issues a session.
 *
 *   GET  /rest/v1/auth/first-run → { open: boolean } and nothing else (no count, no email).
 *   POST /rest/v1/auth/first-run → 201 { managerLoginUrl } on an empty install; otherwise 404 with exactly the body Nest gives
 *        an unknown route (`Cannot POST <url>`), so a closed install answers like one that never had the route.
 * POST is a credential-creating request: CredentialRequestProvenanceGuard (JSON body, trusted Origin) runs before the body is
 * validated, exactly like the password sign-in.
 */
@Controller('rest/v1/auth/first-run')
export class FirstRunController {
  constructor(
    private readonly firstRun: FirstRunService,
    private readonly env: EnvironmentService,
  ) {}

  @Get()
  @Throttle(STATUS_THROTTLE)
  @RateLimitRequired()
  async status(): Promise<{ open: boolean }> {
    return { open: await this.firstRun.isOpen() };
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @UseGuards(CredentialRequestProvenanceGuard)
  @Throttle(SIGN_UP_THROTTLE)
  @RateLimitRequired()
  async signUp(@Body() dto: FirstRunSignUpDto, @Req() req: Request): Promise<{ managerLoginUrl: string }> {
    const ip = resolveClientIp(req, this.env.trustedProxyCidrs);
    const created = await this.firstRun.signUp(dto, { ip, userAgent: req.get('user-agent') ?? null });
    if (!created) throw new NotFoundException(`Cannot ${req.method} ${req.originalUrl}`);
    return created;
  }
}
