import { Transform } from 'class-transformer';
import { IsEmail, IsOptional, IsString, Matches, MaxLength } from 'class-validator';

/** Owner H103: change your OWN sign-in email. `code` only when the caller has two-factor on (TOTP, 6 digits). */
export class RequestOwnEmailChangeDto {
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsEmail()
  @MaxLength(254)
  newEmail!: string;

  @IsOptional()
  @IsString()
  @Matches(/^\d{6}$/, { message: 'Enter the 6-digit code from your authenticator app.' })
  code?: string;
}
