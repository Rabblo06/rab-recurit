import { Allow } from 'class-validator';

import {
  LogicFunctionAiTool,
  LogicFunctionCreateRequest,
  LogicFunctionDeleteRequest,
  LogicFunctionGuidedSpec,
  LogicFunctionMode,
  LogicFunctionTriggers,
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
 */
export class CreateLogicFunctionDto implements LogicFunctionCreateRequest {
  @Allow() name!: string;
  @Allow() description?: string;
  @Allow() timeoutSeconds?: number;
  @Allow() mode!: LogicFunctionMode;
  @Allow() source?: string;
  @Allow() guided?: LogicFunctionGuidedSpec | null;
  @Allow() triggers?: LogicFunctionTriggers;
  @Allow() aiTool?: LogicFunctionAiTool;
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
  @Allow() triggers?: LogicFunctionTriggers;
  @Allow() aiTool?: LogicFunctionAiTool;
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
