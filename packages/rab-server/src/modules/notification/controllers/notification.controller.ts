import { Controller, Get, HttpCode, HttpStatus, Param, Post, Req, Res, UseGuards } from '@nestjs/common';
import type { Request, Response } from 'express';

import { AuthUser } from '../../../engine/decorators/auth-user.decorator';
import { AuthContext } from '../../../engine/core-modules/tenant/auth-context.interface';
import { JwtAuthGuard } from '../../../engine/core-modules/auth/guards/jwt-auth.guard';
import { ConditionalResult, NotificationService } from '../services/notification.service';
import { MobileApplication } from '../../../engine/core-modules/auth/guards/mobile-application.decorator';
import { NO_STORE } from '../../../engine/core-modules/http-cache/cache-control-policy';

/**
 * Step 9 — writes a conditional GET's outcome (decided by the service, after the guards). `no-store` (owner H24, every
 * API response; was `private, no-cache`): nothing keeps the body, so a browser no longer revalidates on its own; a client
 * that sends its own `If-None-Match` still gets a 304. `Vary` names the two identity carriers, and the tag itself is
 * built from the verified identity, so a tag from another session never matches.
 */
function sendConditional<T>(res: Response, result: ConditionalResult<T>): void {
  res.setHeader('ETag', result.etag);
  res.setHeader('Cache-Control', NO_STORE);
  res.vary('Authorization');
  res.vary('Cookie');
  if (result.notModified) {
    res.status(HttpStatus.NOT_MODIFIED).end();
    return;
  }
  res.status(HttpStatus.OK).json(result.body);
}

/** Every authenticated user has their own inbox — no permission flag beyond auth, same pattern as `/offers/mine`. */
@Controller('rest/v1/notifications')
@UseGuards(JwtAuthGuard)
@MobileApplication()
export class NotificationController {
  constructor(private readonly notificationService: NotificationService) {}

  @Get()
  async list(@AuthUser() ctx: AuthContext, @Req() req: Request, @Res() res: Response): Promise<void> {
    sendConditional(res, await this.notificationService.listConditional(ctx, req.headers['if-none-match']));
  }

  @Get('unread-count')
  async unreadCount(@AuthUser() ctx: AuthContext, @Req() req: Request, @Res() res: Response): Promise<void> {
    sendConditional(res, await this.notificationService.unreadCountConditional(ctx, req.headers['if-none-match']));
  }

  @Post(':id/read')
  @HttpCode(HttpStatus.NO_CONTENT)
  markRead(@AuthUser() ctx: AuthContext, @Param('id') id: string) {
    return this.notificationService.markRead(ctx, id);
  }

  @Post('read-all')
  @HttpCode(HttpStatus.NO_CONTENT)
  markAllRead(@AuthUser() ctx: AuthContext) {
    return this.notificationService.markAllRead(ctx);
  }
}
