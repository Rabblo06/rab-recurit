import { PermissionFlag } from '@rab/shared';
import { BadRequestException, Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Patch, Post, Query, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Throttle } from '@nestjs/throttler';

import { AuthUser } from '../../../engine/decorators/auth-user.decorator';
import { AuthContext } from '../../../engine/core-modules/tenant/auth-context.interface';
import { JwtAuthGuard } from '../../../engine/core-modules/auth/guards/jwt-auth.guard';
import { RequireWorkspaceGuard } from '../../../engine/core-modules/tenant/guards/require-workspace.guard';
import { PermissionGuard } from '../../../engine/guards/permission.guard';
import { AVATAR_MAX_BYTES, IMAGE_UPLOAD_THROTTLE, singleImageUploadOptions } from '../../../engine/core-modules/storage/upload-limits';
import { StepUpReauthDto } from '../../../engine/core-modules/auth/dto/step-up-reauth.dto';
import { AddNoteDto } from '../../identity/dto/add-note.dto';
import { ChangePendingEmailDto } from '../../identity/dto/change-pending-email.dto';
import { BulkEmailDto } from '../dto/bulk-email.dto';
import { CreateStaffDto } from '../dto/create-staff.dto';
import { ListStaffDto } from '../dto/list-staff.dto';
import { ListVenueStaffDto } from '../dto/list-venue-staff.dto';
import { VenueStaffTagsDto } from '../dto/venue-staff-tags.dto';
import { UpdateStaffDto } from '../dto/update-staff.dto';
import { StaffService } from '../services/staff.service';
import { MobileApplication } from '../../../engine/core-modules/auth/guards/mobile-application.decorator';
import { ChangeEmailDto } from '../../identity/dto/change-email.dto';

// fast-fail before the buffer is fully read; StorageService re-checks server-side — same shape as ProfileController's own identical constant.
const AVATAR_UPLOAD_OPTIONS = singleImageUploadOptions(AVATAR_MAX_BYTES);

@Controller('rest/v1/staff')
@UseGuards(JwtAuthGuard)
export class StaffController {
  constructor(private readonly staffService: StaffService) {}

  @Get()
  @UseGuards(PermissionGuard(PermissionFlag.STAFF_VIEW))
  list(@AuthUser() ctx: AuthContext, @Query() dto: ListStaffDto) {
    return this.staffService.list(ctx, dto);
  }

  // Declared before `:id` — Nest matches routes in declaration order, so
  // this must come first or `:id` would swallow "venue-directory" as a param.
  @MobileApplication('venue_manager_app')
  @Get('venue-directory')
  @UseGuards(PermissionGuard(PermissionFlag.STAFF_VIEW))
  venueDirectory(@AuthUser() ctx: AuthContext, @Query() dto: ListVenueStaffDto) {
    return this.staffService.venueDirectory(ctx, dto);
  }

  // One assigned team member (owner decision 2026-10-16: the workspace owner assigns Staff; the Venue Manager only reads
  // their own team). 404 for anyone not on the caller's team. Declared before `:id` for the same reason as above.
  @MobileApplication('venue_manager_app')
  @Get('venue-directory/:staffId')
  @UseGuards(PermissionGuard(PermissionFlag.STAFF_VIEW))
  venueTeamMember(@AuthUser() ctx: AuthContext, @Param('staffId', ParseUUIDPipe) staffId: string) {
    return this.staffService.venueTeamMember(ctx, staffId);
  }

  @MobileApplication('venue_manager_app')
  @Patch('venue-directory/:staffId/tags')
  @UseGuards(PermissionGuard(PermissionFlag.STAFF_VIEW))
  setVenueTeamTags(@AuthUser() ctx: AuthContext, @Param('staffId', ParseUUIDPipe) staffId: string, @Body() dto: VenueStaffTagsDto) {
    return this.staffService.setVenueTeamTags(ctx, staffId, dto);
  }

  // CF-08: the Venue Manager role's existing venue-scoped read surface (venue-manager-scoping specs).

  @MobileApplication('venue_manager_app')

  @Get(':id')
  @UseGuards(PermissionGuard(PermissionFlag.STAFF_VIEW))
  get(@AuthUser() ctx: AuthContext, @Param('id') id: string) {
    return this.staffService.get(ctx, id);
  }

  @Post()
  @UseGuards(PermissionGuard(PermissionFlag.STAFF_CREATE), RequireWorkspaceGuard)
  create(@AuthUser() ctx: AuthContext, @Body() dto: CreateStaffDto) {
    return this.staffService.create(ctx, dto);
  }

  @Post('bulk-email')
  @UseGuards(PermissionGuard(PermissionFlag.STAFF_EDIT))
  bulkEmail(@AuthUser() ctx: AuthContext, @Body() dto: BulkEmailDto) {
    return this.staffService.bulkEmail(ctx, dto);
  }

  @Patch(':id')
  @UseGuards(PermissionGuard(PermissionFlag.STAFF_EDIT))
  update(@AuthUser() ctx: AuthContext, @Param('id') id: string, @Body() dto: UpdateStaffDto) {
    return this.staffService.update(ctx, id, dto);
  }

  @Post(':id/avatar')
  @Throttle(IMAGE_UPLOAD_THROTTLE)
  @UseGuards(PermissionGuard(PermissionFlag.STAFF_EDIT))
  @UseInterceptors(FileInterceptor('file', AVATAR_UPLOAD_OPTIONS))
  uploadAvatar(@AuthUser() ctx: AuthContext, @Param('id') id: string, @UploadedFile() file?: { buffer: Buffer }) {
    if (!file) throw new BadRequestException('No file was uploaded.');
    return this.staffService.uploadAvatar(ctx, id, file.buffer);
  }

  @Delete(':id/avatar')
  @UseGuards(PermissionGuard(PermissionFlag.STAFF_EDIT))
  removeAvatar(@AuthUser() ctx: AuthContext, @Param('id') id: string) {
    return this.staffService.removeAvatar(ctx, id);
  }

  @Post(':id/deactivate')
  @UseGuards(PermissionGuard(PermissionFlag.STAFF_DEACTIVATE))
  deactivate(@AuthUser() ctx: AuthContext, @Param('id') id: string) {
    return this.staffService.deactivate(ctx, id);
  }

  @Post(':id/reactivate')
  @UseGuards(PermissionGuard(PermissionFlag.STAFF_DEACTIVATE))
  reactivate(@AuthUser() ctx: AuthContext, @Param('id') id: string) {
    return this.staffService.reactivate(ctx, id);
  }

  /** Wave 5 — named action archiveStaff (leaver; must be deactivated first). */
  @Post(':id/archive')
  @UseGuards(PermissionGuard(PermissionFlag.STAFF_DEACTIVATE), RequireWorkspaceGuard)
  archive(@AuthUser() ctx: AuthContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.staffService.archive(ctx, id);
  }

  /** Wave 5 — named action restoreStaff (comes back deactivated). */
  @Post(':id/restore')
  @UseGuards(PermissionGuard(PermissionFlag.STAFF_DEACTIVATE), RequireWorkspaceGuard)
  restore(@AuthUser() ctx: AuthContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.staffService.restore(ctx, id);
  }

  @Post(':id/reset-password')
  @HttpCode(HttpStatus.NO_CONTENT)
  @UseGuards(PermissionGuard(PermissionFlag.USER_RESET_PASSWORD))
  resetPassword(@AuthUser() ctx: AuthContext, @Param('id') id: string) {
    return this.staffService.resetPassword(ctx, id);
  }

  @Post(':id/resend-invite')
  @UseGuards(PermissionGuard(PermissionFlag.USER_RESET_PASSWORD))
  resendInvite(@AuthUser() ctx: AuthContext, @Param('id') id: string) {
    return this.staffService.resendInvite(ctx, id);
  }

  @Patch(':id/pending-email')
  @UseGuards(PermissionGuard(PermissionFlag.USER_RESET_PASSWORD))
  changePendingEmail(@AuthUser() ctx: AuthContext, @Param('id') id: string, @Body() dto: ChangePendingEmailDto) {
    return this.staffService.changePendingEmail(ctx, id, dto);
  }

  /** General "change email" — active or pending, one mutation either way (see `StaffService.changeEmail`'s own doc comment). */
  @Patch(':id/email')
  @UseGuards(PermissionGuard(PermissionFlag.STAFF_EDIT))
  changeEmail(@AuthUser() ctx: AuthContext, @Param('id') id: string, @Body() dto: ChangeEmailDto) {
    return this.staffService.changeEmail(ctx, id, dto);
  }

  @Get(':id/timeline')
  @UseGuards(PermissionGuard(PermissionFlag.STAFF_VIEW))
  getTimeline(@AuthUser() ctx: AuthContext, @Param('id') id: string) {
    return this.staffService.getTimeline(ctx, id);
  }

  @Get(':id/notes')
  @UseGuards(PermissionGuard(PermissionFlag.STAFF_VIEW))
  listNotes(@AuthUser() ctx: AuthContext, @Param('id') id: string) {
    return this.staffService.listNotes(ctx, id);
  }

  @Get(':id/emails')
  @UseGuards(PermissionGuard(PermissionFlag.STAFF_VIEW))
  listEmails(@AuthUser() ctx: AuthContext, @Param('id') id: string) {
    return this.staffService.listEmails(ctx, id);
  }

  @Post(':id/notes')
  @UseGuards(PermissionGuard(PermissionFlag.STAFF_EDIT))
  addNote(@AuthUser() ctx: AuthContext, @Param('id') id: string, @Body() dto: AddNoteDto) {
    return this.staffService.addNote(ctx, id, dto);
  }

  @Post(':id/cancel-invite')
  @HttpCode(HttpStatus.NO_CONTENT)
  @UseGuards(PermissionGuard(PermissionFlag.USER_RESET_PASSWORD))
  cancelInvite(@AuthUser() ctx: AuthContext, @Param('id') id: string) {
    return this.staffService.cancelInvite(ctx, id);
  }

  /** P2.8 — step-up reauth: `currentPassword` is required and verified before anything else runs. */
  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @UseGuards(PermissionGuard(PermissionFlag.STAFF_DEACTIVATE))
  deleteUser(@AuthUser() ctx: AuthContext, @Param('id') id: string, @Body() dto: StepUpReauthDto) {
    return this.staffService.deleteUser(ctx, id, dto.currentPassword);
  }

  /**
   * Owner 0g: GDPR erasure of an already deleted Staff account (anonymises the account row, keeps it for history). Step-up
   * reauth: `currentPassword` is required and verified before anything else runs; the service re-checks STAFF_DEACTIVATE.
   */
  @Post(':id/erase-personal-data')
  @HttpCode(HttpStatus.NO_CONTENT)
  @UseGuards(PermissionGuard(PermissionFlag.STAFF_DEACTIVATE))
  erasePersonalData(@AuthUser() ctx: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: StepUpReauthDto) {
    return this.staffService.erasePersonalData(ctx, id, dto.currentPassword);
  }
}
