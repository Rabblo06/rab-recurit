import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';

import { AuthUser } from '../../../engine/decorators/auth-user.decorator';
import { JwtAuthGuard } from '../../../engine/core-modules/auth/guards/jwt-auth.guard';
import { AVATAR_MAX_BYTES, singleImageUploadOptions } from '../../../engine/core-modules/storage/upload-limits';
import { AuthContext } from '../../../engine/core-modules/tenant/auth-context.interface';
import { RequestOwnEmailChangeDto } from '../dto/request-own-email-change.dto';
import { UpdateNotificationPreferenceDto } from '../dto/update-notification-preference.dto';
import { UpdateProfileDto } from '../dto/update-profile.dto';
import { UpdateUserPreferenceDto } from '../dto/update-user-preference.dto';
import { OwnEmailChangeService } from '../services/own-email-change.service';
import { ProfileService } from '../services/profile.service';
import { MobileApplication } from '../../../engine/core-modules/auth/guards/mobile-application.decorator';

// fast-fail before the buffer is fully read; StorageService re-checks server-side
const AVATAR_UPLOAD_OPTIONS = singleImageUploadOptions(AVATAR_MAX_BYTES);

/**
 * Every route here operates on the caller's own account only — no
 * PermissionFlag gate, because there's nothing to grant/revoke: a user
 * always has access to their own profile/preferences/sessions.
 */
@Controller('rest/v1/profile')
@UseGuards(JwtAuthGuard)
// CF-08: owner-approved mobile surface ("profile ... permitted uploads"). Self-scoped: every route acts on the caller's own
// account or on files the storage service authorises for the caller.
@MobileApplication()
export class ProfileController {
  constructor(
    private readonly profileService: ProfileService,
    private readonly ownEmailChange: OwnEmailChangeService,
  ) {}

  @Get()
  getProfile(@AuthUser() ctx: AuthContext) {
    return this.profileService.getProfile(ctx);
  }

  @Patch()
  updateProfile(@AuthUser() ctx: AuthContext, @Body() dto: UpdateProfileDto) {
    return this.profileService.updateProfile(ctx, dto);
  }

  /** Owner H103: change your own sign-in email. Nothing changes until the link sent to the new address is used. */
  @Post('email')
  @HttpCode(HttpStatus.ACCEPTED)
  requestEmailChange(@AuthUser() ctx: AuthContext, @Body() dto: RequestOwnEmailChangeDto) {
    return this.ownEmailChange.request(ctx, { newEmail: dto.newEmail, code: dto.code });
  }

  @Post('email/resend')
  @HttpCode(HttpStatus.ACCEPTED)
  resendEmailChange(@AuthUser() ctx: AuthContext) {
    return this.ownEmailChange.resend(ctx);
  }

  @Post('avatar')
  @UseInterceptors(FileInterceptor('file', AVATAR_UPLOAD_OPTIONS))
  uploadAvatar(@AuthUser() ctx: AuthContext, @UploadedFile() file?: { buffer: Buffer }) {
    if (!file) throw new BadRequestException('No file was uploaded.');
    return this.profileService.uploadAvatar(ctx, file.buffer);
  }

  @Delete('avatar')
  deleteAvatar(@AuthUser() ctx: AuthContext) {
    return this.profileService.deleteAvatar(ctx);
  }

  @Get('preferences')
  getPreferences(@AuthUser() ctx: AuthContext) {
    return this.profileService.getPreferences(ctx);
  }

  @Patch('preferences')
  updatePreferences(@AuthUser() ctx: AuthContext, @Body() dto: UpdateUserPreferenceDto) {
    return this.profileService.updatePreferences(ctx, dto);
  }

  @Get('sessions')
  listSessions(@AuthUser() ctx: AuthContext) {
    return this.profileService.listSessions(ctx);
  }

  @Delete('sessions/:familyId')
  @HttpCode(HttpStatus.NO_CONTENT)
  revokeSession(@AuthUser() ctx: AuthContext, @Param('familyId') familyId: string) {
    return this.profileService.revokeSession(ctx, familyId);
  }

  @Delete('sessions')
  revokeAllOtherSessions(@AuthUser() ctx: AuthContext) {
    return this.profileService.revokeAllOtherSessions(ctx);
  }

  @Post('sessions/logout-all')
  revokeAllSessions(@AuthUser() ctx: AuthContext) {
    return this.profileService.revokeAllSessions(ctx);
  }

  @Get('notification-preferences')
  listNotificationPreferences(@AuthUser() ctx: AuthContext) {
    return this.profileService.listNotificationPreferences(ctx);
  }

  @Patch('notification-preferences')
  updateNotificationPreference(@AuthUser() ctx: AuthContext, @Body() dto: UpdateNotificationPreferenceDto) {
    return this.profileService.updateNotificationPreference(ctx, dto);
  }
}
