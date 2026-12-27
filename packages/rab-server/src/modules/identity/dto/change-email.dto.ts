import { IsString, MaxLength } from 'class-validator';

/** CF-04: redemption of the single-use token mailed to the new address. */
export class ConfirmEmailChangeDto {
  @IsString()
  @MaxLength(256)
  token!: string;
}
