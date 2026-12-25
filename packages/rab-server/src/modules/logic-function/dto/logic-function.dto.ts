import { Allow } from 'class-validator';

import {
  LogicFunctionCreateRequest,
  LogicFunctionDeleteRequest,
  LogicFunctionGuidedSpec,
  LogicFunctionMode,
  LogicFunctionUpdateRequest,
} from '../contract/logic-function.contract';

/**
 * Request bodies of the logic function routes (contract). The DTOs are the anti-mass-assignment control: with the global
 * `whitelist + forbidNonWhitelisted` pipe, a body carrying ANY key not declared here — `organisationId`, `workspaceId`,
 * `ownerUserId`, `id`, `version`, `status`, `deletedAt`, `createdAt`, ... — is a 400 before the service runs, never
 * silently applied or ignored. Owner, workspace and organisation come from the verified session only.
 *
 * `@Allow()` only whitelists a key; every VALUE (types, the timeout integer 1..900, the exact nested allow-lists) is
 * validated by the service (logic-function-validation.ts), so a job or another service calling the service directly gets
 * exactly the same answers and specific problems as an HTTP client.
 *
 * `triggers` is declared only so the answer is the specific 400 `TRIGGER_COMING_SOON` (HTTP, Cron, Database event and
 * Workflow action are "Coming soon"; the service refuses ANY value and stores nothing). The AI tool's input schema is not a
 * request field: the server derives it from the program (`toolInputSchema` or the old `aiTool` in a body → 400).
 */
export class CreateLogicFunctionDto implements LogicFunctionCreateRequest {
  @Allow() name!: string;
  @Allow() description?: string;
  @Allow() timeoutSeconds?: number;
  @Allow() mode!: LogicFunctionMode;
  @Allow() source?: string;
  @Allow() guided?: LogicFunctionGuidedSpec | null;
  @Allow() isTool?: boolean;
  @Allow() triggers?: unknown;
}

/** `PATCH /rest/v1/logic-functions/:id`: a partial update; `expectedVersion` is required (stale → 409). */
export class UpdateLogicFunctionDto implements LogicFunctionUpdateRequest {
  @Allow() expectedVersion!: number;
  @Allow() name?: string;
  @Allow() description?: string;
  @Allow() timeoutSeconds?: number;
  @Allow() mode?: LogicFunctionMode;
  @Allow() source?: string;
  @Allow() guided?: LogicFunctionGuidedSpec | null;
  @Allow() isTool?: boolean;
  @Allow() triggers?: unknown;
}

/** `DELETE /rest/v1/logic-functions/:id`: the confirmation and the version the user saw. */
export class DeleteLogicFunctionDto implements LogicFunctionDeleteRequest {
  @Allow() confirm!: true;
  @Allow() expectedVersion!: number;
}

/** `GET /rest/v1/logic-functions?search=`: the only query key (any other is a 400). */
export class ListLogicFunctionsQueryDto {
  @Allow() search?: string;
}
