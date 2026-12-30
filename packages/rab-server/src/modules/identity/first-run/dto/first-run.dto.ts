import { MAX_PASSWORD_LENGTH } from '@rab/shared';
import { Transform } from 'class-transformer';
import { IsEmail, IsString, Matches, MaxLength, MinLength } from 'class-validator';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : value);

/**
 * The first-run sign-up (owner H66/H90 (a), §117). Exactly these five fields: with the global `forbidNonWhitelisted`, a body
 * carrying `organisationId`, `role`, `isPlatformAdmin`, `status` or anything else is a 400 before the service runs (§117
 * abuse case 5). The limits match the database function's own checks (email ≤ 320, names ≤ 200 there, ≤ 100 here like every
 * other sign-up form, organisation name ≤ 120), so a refusal is a readable 400, never a 22023 from SQL.
 */
export class FirstRunSignUpDto {
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim().toLowerCase() : value))
  @IsString()
  @MaxLength(320)
  @IsEmail({}, { message: 'Enter a valid email address.' })
  email!: string;

  @Transform(trim)
  @IsString()
  @MinLength(1, { message: 'Enter your first name.' })
  @MaxLength(100)
  @Matches(/\S/, { message: 'Enter your first name.' })
  firstName!: string;

  @Transform(trim)
  @IsString()
  @MinLength(1, { message: 'Enter your last name.' })
  @MaxLength(100)
  @Matches(/\S/, { message: 'Enter your last name.' })
  lastName!: string;

  @Transform(trim)
  @IsString()
  @MinLength(1, { message: 'Enter your organisation name.' })
  @MaxLength(120, { message: 'Enter your organisation name (up to 120 characters).' })
  @Matches(/\S/, { message: 'Enter your organisation name.' })
  organisationName!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(MAX_PASSWORD_LENGTH)
  password!: string;
}
