import { Transform } from 'class-transformer';
import { IsEmail, IsOptional, IsString, MaxLength } from 'class-validator';

/** Shared by Manager and Staff "Change Pending Email" actions — corrects a wrong email before activation. */
export class ChangePendingEmailDto {
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsEmail()
  email!: string;

  /** #525 review / H99 proposal: the actor's own current password, required like every email change (checked in the service). */
  @IsOptional()
  @IsString()
  @MaxLength(1024)
  currentPassword?: string;

  /** The actor's current authenticator code; required when the actor has two-factor on (owner decision H64, like Twenty). */
  @IsOptional()
  @IsString()
  @MaxLength(32)
  code?: string;
}
