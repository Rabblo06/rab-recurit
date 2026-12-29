import { PermissionFlag } from '@rab/shared';
import { Body, Controller, Get, HttpCode, HttpException, HttpStatus, Param, ParseUUIDPipe, Patch, Post, Query, Res, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { Type } from 'class-transformer';
import { IsInt, IsOptional, IsString, IsUUID, Max, MaxLength, Min } from 'class-validator';
import { Response } from 'express';

import { IssueRecoveryCodeDto } from '../../../engine/core-modules/auth/dto/two-factor.dto';

import { JwtAuthGuard } from '../../../engine/core-modules/auth/guards/jwt-auth.guard';
import { ManagerApplication } from '../../../engine/core-modules/auth/guards/manager-application.decorator';
import { IssuedRecoveryCodeService } from '../../../engine/core-modules/auth/two-factor/issued-recovery-code.service';
import { RateLimitRequired } from '../../../engine/core-modules/throttler/rab-throttler.guard';
import { AuthContext } from '../../../engine/core-modules/tenant/auth-context.interface';
import { AuthUser } from '../../../engine/decorators/auth-user.decorator';
import { PermissionGuard } from '../../../engine/guards/permission.guard';
import { MembersService } from '../services/members.service';

export class ListMembersDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(1000000)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}

export class ChangeMemberRoleDto {
  @IsUUID()
  roleId!: string;
}

/** Settings → Members → Team. The workspace owner's view of their workspace's members; see MembersService. */
@ManagerApplication()
@Controller('rest/v1/members')
@UseGuards(JwtAuthGuard, PermissionGuard(PermissionFlag.ROLE_VIEW))
export class MembersController {
  constructor(
    private readonly members: MembersService,
    private readonly issuedRecoveryCodes: IssuedRecoveryCodeService,
  ) {}

  /** role.view (class guard, and again in the service) and an ACTIVE membership of the bound workspace (service + definer). */
  @Get('directory')
  directory(@AuthUser() ctx: AuthContext, @Query() query: ListMembersDto) {
    return this.members.directory(ctx, query);
  }

  @Get()
  list(@AuthUser() ctx: AuthContext, @Query() query: ListMembersDto) {
    return this.members.list(ctx, { search: query.search, page: query.page ?? 1, limit: query.limit ?? 25 });
  }

  @Patch(':userId/role')
  @HttpCode(204)
  @UseGuards(PermissionGuard(PermissionFlag.ROLE_MANAGE))
  changeRole(@AuthUser() ctx: AuthContext, @Param('userId', new ParseUUIDPipe()) userId: string, @Body() dto: ChangeMemberRoleDto) {
    return this.members.changeRole(ctx, userId, dto.roleId);
  }

  @Post(':userId/suspend')
  @HttpCode(204)
  @UseGuards(PermissionGuard(PermissionFlag.ROLE_MANAGE))
  suspend(@AuthUser() ctx: AuthContext, @Param('userId', new ParseUUIDPipe()) userId: string) {
    return this.members.suspend(ctx, userId);
  }

  @Post(':userId/reinstate')
  @HttpCode(204)
  @UseGuards(PermissionGuard(PermissionFlag.ROLE_MANAGE))
  reinstate(@AuthUser() ctx: AuthContext, @Param('userId', new ParseUUIDPipe()) userId: string) {
    return this.members.reinstate(ctx, userId);
  }

  /**
   * Admin sign-in like Twenty, PR 4 (API contract 7.4b): the CEO issues a member of their OWN organisation a one-time
   * recovery code (1 hour, shown once). Guards: role.view (class) + role.manage; the CEO-only rule, the 404 for anyone
   * outside the organisation and the per-issuer limit are in `IssuedRecoveryCodeService.issueAsCeo` (layer 2).
   */
  @Post(':userId/two-factor/recovery-code')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @RateLimitRequired()
  @UseGuards(PermissionGuard(PermissionFlag.ROLE_MANAGE))
  async issueRecoveryCode(
    @AuthUser() ctx: AuthContext,
    @Param('userId', new ParseUUIDPipe()) userId: string,
    @Body() dto: IssueRecoveryCodeDto,
    @Res({ passthrough: true }) response: Response,
  ) {
    try {
      return await this.issuedRecoveryCodes.issueAsCeo(ctx, userId, dto.code);
    } catch (error) {
      if (error instanceof HttpException && error.getStatus() === HttpStatus.TOO_MANY_REQUESTS) {
        const body = error.getResponse() as { retryAfter?: number };
        if (body.retryAfter) response.setHeader('Retry-After', body.retryAfter);
      }
      throw error;
    }
  }
}
