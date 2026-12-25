import { HttpException, HttpStatus, Inject, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { z } from 'zod';

import { TenantContextService } from '../../../../engine/core-modules/tenant/tenant-context.service';
import type { AiCustomToolDescriptor, AiCustomToolResult, AiCustomToolSource } from '../../../ai/contracts/tools';
import { AiActor, aiTenantContext } from '../../../ai/services/ai-access.service';
import { sanitiseText } from '../../../ai/tools/ai-output-guard';
import { AI_CUSTOM_TOOL_PREFIX, AI_TOOL_FORBIDDEN_INPUT_KEYS, AI_TOOL_MAX_DESCRIPTION_CHARS } from '../../../ai/tools/ai-tool.constants';
import { AiToolRegistry } from '../../../ai/tools/ai-tool-registry.service';
import { AI_TOOL_NAME_PATTERN } from '../../../ai/tools/ai-tool.types';
import {
  LOGIC_FUNCTION_AI_PARAMETER_NAME_PATTERN,
  LOGIC_FUNCTION_LIMITS,
  LOGIC_FUNCTION_REPOSITORY,
  LogicFunctionAiParameter,
  LogicFunctionRecord,
  LogicFunctionRepositoryPort,
  logicFunctionToolName,
} from '../../contract/logic-function.contract';
import { LogicFunctionNotAvailableException } from '../exceptions/execution.exceptions';
import { LogicFunctionExecutorService } from './logic-function-executor.service';
import { LogicFunctionPermissionService } from './logic-function-permission.service';

/** Characters of one string argument a custom tool accepts (the model's text; the runner bounds it again). */
const MAX_STRING_ARG_CHARS = 500;
const SUMMARY_PREFIX = 'Your saved function: ';

/**
 * The ONE `AiCustomToolSource` (modules/ai/contracts/tools.ts), registered with the AI tool registry at boot. A saved
 * function appears as an AI tool ONLY to its owner, only while `aiTool.enabled`, and only with its saved parameter schema.
 *
 *   listFor — every turn, fresh (no cache): the owner's live, enabled functions through be-core's repository port in the
 *             owner's own tenant context (RLS org + owner predicates, plus the port's explicit owner filter), and an
 *             in-code second net on organisation, workspace, owner and `enabled`.
 *   (Twenty's logic-function tool provider, re-implemented: a tool is built from the saved name, description and input
 *   schema, and permission is checked on every call — here also before every listing.) Only the AI tool trigger is live.
 *   invoke  — every call: the AI gates re-read for this run, the function RE-LOADED by id as the owner and refused as
 *             `unknown_tool` when it is gone, disabled, renamed or re-versioned since the turn listed it; the arguments
 *             re-validated against the CURRENT saved schema; then the shared run service (rate, concurrency, timeout,
 *             ReadPort flag re-checks, `logic_function.executed` audit). A built-in tool is never reachable from here.
 */
@Injectable()
export class LogicFunctionToolProvider implements AiCustomToolSource, OnModuleInit {
  private readonly logger = new Logger(LogicFunctionToolProvider.name);

  constructor(
    private readonly registry: AiToolRegistry,
    private readonly tenantContext: TenantContextService,
    private readonly runs: LogicFunctionExecutorService,
    private readonly permission: LogicFunctionPermissionService,
    @Inject(LOGIC_FUNCTION_REPOSITORY) private readonly repository: LogicFunctionRepositoryPort,
  ) {}

  onModuleInit(): void {
    this.registry.registerCustomToolSource(this);
  }

  async listFor(actor: AiActor): Promise<readonly AiCustomToolDescriptor[]> {
    // The owner removed, or no longer holding Workspace AI access: their functions leave the tools at once (records kept).
    if (!(await this.permission.canRun(actor))) return [];
    const ctx = aiTenantContext(actor);
    const records = await this.tenantContext.runInTenantContext(ctx, (m) => this.repository.listAiTools(m, idsOf(actor)), { readOnly: true });
    const out: AiCustomToolDescriptor[] = [];
    for (const record of records) {
      if (!ownedLiveEnabled(record, actor)) continue;
      const descriptor = descriptorOf(record);
      if (descriptor) out.push(descriptor);
    }
    return out;
  }

  async invoke(actor: AiActor, tool: Pick<AiCustomToolDescriptor, 'functionId' | 'version' | 'name'>, args: Record<string, unknown>, signal?: AbortSignal): Promise<AiCustomToolResult> {
    let gate;
    try {
      gate = await this.permission.assertCanRun(actor);
    } catch (error) {
      if (error instanceof LogicFunctionNotAvailableException) return { ok: false, code: 'denied' };
      throw error;
    }
    const ctx = aiTenantContext(actor);
    const record = await this.tenantContext.runInTenantContext(ctx, (m) => this.repository.findOwned(m, idsOf(actor), tool.functionId), { readOnly: true });
    // Gone, not the owner's, disabled, renamed or re-versioned since the turn listed it: the same answer as an unknown tool.
    if (!record || !ownedLiveEnabled(record, actor) || record.version !== tool.version || logicFunctionToolName(record.name) !== tool.name) return { ok: false, code: 'unknown_tool' };
    const schema = parameterSchemaOf(record.aiTool.parameters);
    const parsed = schema?.safeParse(args);
    if (!schema || !parsed?.success) return { ok: false, code: 'invalid_input' };
    try {
      const result = await this.runs.execute(
        gate,
        { mode: record.mode, source: record.source, guided: record.guided, timeoutSeconds: record.timeoutSeconds },
        { value: parsed.data },
        { action: 'executed', trigger: 'ai_tool', functionId: record.id, version: record.version },
        signal,
      );
      if (result.ok) return { ok: true, output: result.value };
      const code = result.error.code;
      if (code === 'READ_NOT_PERMITTED') return { ok: false, code: 'denied' };
      if (code === 'INVALID_INPUT' || code === 'INVALID_PARAMETER' || code === 'INPUT_TOO_LARGE' || code === 'INPUT_TOO_DEEP' || code === 'READ_INVALID_ARGUMENT') return { ok: false, code: 'invalid_input' };
      return { ok: false, code: 'tool_failed' };
    } catch (error) {
      if (error instanceof HttpException && error.getStatus() === HttpStatus.TOO_MANY_REQUESTS) return { ok: false, code: 'tool_call_limit' };
      // The disabled driver (platform AI switched off between the gate and the run): refused like any other gate.
      if (error instanceof LogicFunctionNotAvailableException) return { ok: false, code: 'denied' };
      this.logger.warn('custom tool run refused: limiter_unavailable_or_internal');
      return { ok: false, code: 'tool_failed' };
    }
  }
}

function idsOf(actor: Pick<AiActor, 'organisationId' | 'workspaceId' | 'userId'>) {
  return { organisationId: actor.organisationId, workspaceId: actor.workspaceId, userId: actor.userId };
}

/** The in-code second net (the port and RLS already filter): this actor's own, live, AI-enabled function. */
function ownedLiveEnabled(record: LogicFunctionRecord, actor: Pick<AiActor, 'organisationId' | 'workspaceId' | 'userId'>): boolean {
  return (
    record.organisationId === actor.organisationId &&
    record.workspaceId === actor.workspaceId &&
    record.ownerUserId === actor.userId &&
    record.deletedAt === null &&
    record.aiTool?.enabled === true
  );
}

/** A saved function as a turn offers it, or null when its saved schema cannot be offered safely. */
export function descriptorOf(record: LogicFunctionRecord): AiCustomToolDescriptor | null {
  const name = logicFunctionToolName(record.name);
  if (!name.startsWith(AI_CUSTOM_TOOL_PREFIX) || !AI_TOOL_NAME_PATTERN.test(name)) return null;
  const input = parameterSchemaOf(record.aiTool.parameters);
  if (!input) return null;
  // Owner-written text reaches the system prompt: one line, no control characters or markup, masked, bounded.
  const text = ownerText(record.description || record.name) || record.name;
  const summary = `${SUMMARY_PREFIX}${text}`.slice(0, AI_TOOL_MAX_DESCRIPTION_CHARS);
  return { functionId: record.id, version: record.version, name, summary, input };
}

/**
 * The saved AI parameter list → a STRICT zod object (unknown keys refused), the only argument check of a custom tool.
 * Types: string (≤ 500 characters), number (finite), integer (safe), boolean, date (today / tomorrow / YYYY-MM-DD).
 * A name that is malformed, duplicated or one of the forbidden identity / status / SQL keys makes the tool unofferable
 * (null): it is never "fixed up" silently.
 */
export function parameterSchemaOf(parameters: readonly LogicFunctionAiParameter[] | undefined): z.ZodObject | null {
  const list = Array.isArray(parameters) ? parameters : [];
  if (list.length > LOGIC_FUNCTION_LIMITS.aiParametersMax) return null;
  const shape: Record<string, z.ZodType> = {};
  for (const p of list) {
    if (!p || typeof p.name !== 'string' || !LOGIC_FUNCTION_AI_PARAMETER_NAME_PATTERN.test(p.name) || p.name in shape) return null;
    if (AI_TOOL_FORBIDDEN_INPUT_KEYS.includes(p.name)) return null;
    let field: z.ZodType;
    switch (p.type) {
      case 'string':
        field = z.string().max(MAX_STRING_ARG_CHARS);
        break;
      case 'number':
        field = z.number().finite();
        break;
      case 'integer':
        field = z.number().int().min(Number.MIN_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER);
        break;
      case 'boolean':
        field = z.boolean();
        break;
      case 'date':
        field = z.union([z.literal('today'), z.literal('tomorrow'), z.iso.date()]);
        break;
      default:
        return null;
    }
    const description = typeof p.description === 'string' ? ownerText(p.description).slice(0, LOGIC_FUNCTION_LIMITS.aiParameterDescriptionMaxChars) : '';
    if (description) field = field.describe(description);
    shape[p.name] = p.required === true ? field : field.optional();
  }
  return z.strictObject(shape);
}

/** Owner-written text bound for the model: format / bidi / zero-width characters (\p{Cf}) removed, then the AI text guard. */
function ownerText(value: string): string {
  return sanitiseText(value.replace(/\p{Cf}/gu, ''));
}
