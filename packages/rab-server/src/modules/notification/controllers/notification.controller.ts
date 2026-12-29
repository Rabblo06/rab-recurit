import { Controller, Get, HttpCode, HttpStatus, Param, Post, Req, Res, UseGuards } from '@nestjs/common';
import type { Request, Response } from 'express';

import { AuthUser } from '../../../engine/decorators/auth-user.decorator';
import { AuthContext } from '../../../engine/core-modules/tenant/auth-context.interface';
import { JwtAuthGuard } from '../../../engine/core-modules/auth/guards/jwt-auth.guard';
import { ConditionalResult, NotificationService } from '../services/notification.service';
import { MobileApplication } from '../../../engine/core-modules/auth/guards/mobile-application.decorator';

/**
 * Step 9 — writes a conditional GET's outcome (decided by the service, after the guards). `private, no-cache`: a browser
 * or app may keep the body but must revalidate every time, and no shared cache may keep it at all. `Vary` names the two
 * identity carriers, and the tag itself is built from the verified identity, so a tag from another session never matches.
 */
function sendConditional<T>(res: Response, result: ConditionalResult<T>): void {
  res.setHeader('ETag', result.etag);
  res.setHeader('Cache-Control', 'private, no-cache');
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
