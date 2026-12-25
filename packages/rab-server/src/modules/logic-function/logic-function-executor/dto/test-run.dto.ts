import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsString, Matches, Max, MaxLength, Min, ValidateNested } from 'class-validator';

import { LOGIC_FUNCTION_GUIDED_DATE_FILTERS, LOGIC_FUNCTION_LIMITS, LOGIC_FUNCTION_MODES } from '../../contract/logic-function.contract';
import type { LogicFunctionGuidedDateFilter, LogicFunctionGuidedSpec, LogicFunctionMode } from '../../contract/logic-function.contract';

/** Characters of the Test tab's JSON input text (the runner then bounds its UTF-8 bytes and depth before JSON.parse). */
export const LOGIC_FUNCTION_TEST_INPUT_MAX_CHARS = 16_000;
const LOOKUP_NAME = /^[a-z][a-z0-9_]{2,63}$/;

/** Guided mode of an UNSAVED draft. Shape only: whether the caller may use `lookup` is decided at the run, every run. */
export class TestGuidedSpecDto implements LogicFunctionGuidedSpec {
  @IsString()
  @Matches(LOOKUP_NAME)
  lookup!: string;

  @IsOptional()
  @IsIn([...LOGIC_FUNCTION_GUIDED_DATE_FILTERS])
  dateFilter!: LogicFunctionGuidedDateFilter | null;

  @IsOptional()
  @IsString()
  @MaxLength(LOGIC_FUNCTION_LIMITS.guidedNameFilterMaxChars)
  nameFilter!: string | null;

  @IsInt()
  @Min(1)
  @Max(LOGIC_FUNCTION_LIMITS.guidedResultLimitMax)
  limit!: number;
}

/**
 * `POST /rest/v1/logic-functions/test` — Test an UNSAVED draft. Nothing is saved: the draft lives only in this request.
 * Identity, organisation and workspace come from the verified session; a body carrying `organisationId`, `ownerUserId`,
 * `id`, `version` or any other undeclared key is a 400 (forbidNonWhitelisted, global). The timeout is validated as an
 * integer 1..900 here AND capped by the server at the run.
 */
export class TestDraftLogicFunctionDto {
  @IsIn([...LOGIC_FUNCTION_MODES])
  mode!: LogicFunctionMode;

  @IsOptional()
  @IsString()
  @MaxLength(LOGIC_FUNCTION_LIMITS.sourceMaxBytes)
  source?: string;

  @IsOptional()
  @ValidateNested()
  @Type(() => TestGuidedSpecDto)
  guided?: TestGuidedSpecDto | null;

  @IsInt()
  @Min(LOGIC_FUNCTION_LIMITS.timeoutMinSeconds)
  @Max(LOGIC_FUNCTION_LIMITS.timeoutMaxSeconds)
  timeoutSeconds!: number;

  /** The editor's JSON text (never pre-parsed by the client; the runner parses it with its limits). */
  @IsString()
  @MaxLength(LOGIC_FUNCTION_TEST_INPUT_MAX_CHARS)
  input!: string;
}

/** `POST /rest/v1/logic-functions/:id/test` — Test the SAVED version of one of the caller's own functions. */
export class TestSavedLogicFunctionDto {
  @IsString()
  @MaxLength(LOGIC_FUNCTION_TEST_INPUT_MAX_CHARS)
  input!: string;
}
