import { SmtpEncryption, SmtpEncryptionType } from '@rab/shared';
import { IsEmail, IsIn, IsInt, IsOptional, IsString, Max, MaxLength, Min, MinLength } from 'class-validator';

/**
 * Decision 105 (owner, 2026-12-09): the SMTP password is no longer stored. Real sends use EMAIL_SMTP_* from the environment
 * and the admin SMTP test takes the password in its own request (TestSmtpDto), so this DTO has no `password` field: a body
 * carrying one is a 400 under the global `forbidNonWhitelisted` validation, never silently ignored.
 */
export class UpdateSmtpConfigDto {
  @IsString()
  @MinLength(1)
  // SMTP-TLS-01 re-review N4: a DNS name is at most 253 characters.
  @MaxLength(253)
  host!: string;

  @IsInt()
  @Min(1)
  @Max(65535)
  port!: number;

  @IsIn(Object.values(SmtpEncryption))
  encryption!: SmtpEncryptionType;

  @IsOptional()
  @IsString()
  username?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  fromName?: string;

  @IsEmail()
  fromEmail!: string;
}
