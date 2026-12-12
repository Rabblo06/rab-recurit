import { SmtpEncryption, SmtpEncryptionType } from '@rab/shared';
import { IsEmail, IsIn, IsInt, IsOptional, IsString, Max, MaxLength, Min, MinLength } from 'class-validator';

/**
 * Tested against UNSAVED form values, so an admin can verify a connection
 * before persisting it. `password` is optional at validation time only:
 * AdminPanelService.testSmtp refuses (400, audited) a test without one,
 * because no SMTP password is stored (Decision 105, 2026-12-09).
 */
export class TestSmtpDto {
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
  password?: string;

  /** Only present for "Send Test Email" — omitted for a plain connection test. */
  @IsOptional()
  @IsEmail()
  sendTo?: string;
}
