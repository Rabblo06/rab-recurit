import { HttpException, HttpStatus, Inject, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { z } from 'zod';

import { TenantContextService } from '../../../../engine/core-modules/tenant/tenant-context.service';
import type { AiCustomToolAudit, AiCustomToolDescriptor, AiCustomToolResult, AiCustomToolSource } from '../../../ai/contracts/tools';
import { AiActor, aiTenantContext } from '../../../ai/services/ai-access.service';
import { sanitiseText } from '../../../ai/tools/ai-output-guard';
import { AI_TOOL_FORBIDDEN_INPUT_KEYS, AI_TOOL_MAX_DESCRIPTION_CHARS } from '../../../ai/tools/ai-tool.constants';
import { AiToolRegistry } from '../../../ai/tools/ai-tool-registry.service';
import { AI_TOOL_NAME_PATTERN } from '../../../ai/tools/ai-tool.types';
import {
  LOGIC_FUNCTION_LIMITS,
  LOGIC_FUNCTION_REPOSITORY,
  LogicFunctionRecord,
  LOGIC_FUNCTION_TOOL_PARAMETER_NAME_PATTERN,
  LogicFunctionToolInputSchema,
  LogicFunctionRepositoryPort,
  logicFunctionToolName,
} from '../../contract/logic-function.contract';
import { LogicFunctionNotAvailableException } from '../../logic-function-executor/exceptions/execution.exceptions';
import { LogicFunctionExecutorService } from '../../logic-function-executor/services/logic-function-executor.service';
import { LogicFunctionPermissionService } from '../../logic-function-permission/services/logic-function-permission.service';
import { LOGIC_FUNCTION_TOOL_AUDIT_LABEL, LOGIC_FUNCTION_TOOL_PREFIX, LOGIC_FUNCTION_TOOL_RESULT_KEY } from '../constants/logic-function-tool.constants';

/** Characters of one string argument a custom tool accepts (the model's text; the runner bounds it again). */
const MAX_STRING_ARG_CHARS = 500;
/** Items of one array argument a custom tool accepts (the runner's input byte bound applies on top). */
const MAX_ARRAY_ARG_ITEMS = 100;
/** Characters of a parameter description shown to the model. */
const MAX_PARAMETER_DESCRIPTION_CHARS = 200;
const SUMMARY_PREFIX = 'Your saved function: ';

/** What a turn listed (`AiCustomToolDescriptor.ref`): the function and the version its catalogue line was built from. */
interface LogicFunctionToolRef {
  functionId: string;
  version: number;
}

/**
 * The ONE `AiCustomToolSource` (modules/ai/contracts/tools.ts), registered with the AI tool registry at boot. A saved
 * function appears as an AI tool ONLY to its owner, only while `isTool`, and only with its input schema (derived by be-core from the program on save).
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

  /** fn_ naming, the audit label and the result key (A5 / H59): the registry checks them once at registration. */
  readonly naming = Object.freeze({
    prefix: LOGIC_FUNCTION_TOOL_PREFIX,
    auditLabel: LOGIC_FUNCTION_TOOL_AUDIT_LABEL,
    outputFields: Object.freeze([LOGIC_FUNCTION_TOOL_RESULT_KEY]),
  });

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

  /** Audit rows name the function by id only (its name is the owner's private text). */
  auditOf(tool: AiCustomToolDescriptor): AiCustomToolAudit {
    const ref = refOf(tool);
    if (!ref) throw new Error('not a logic-function tool');
    return { learned: `${LOGIC_FUNCTION_TOOL_AUDIT_LABEL}:${ref.functionId}`, extra: { functionId: ref.functionId } };
  }

  /** The function's result, wrapped under the one result key (the registry's output guard runs on this). */
  wrapOutput(output: unknown): Record<string, unknown> {
    return { [LOGIC_FUNCTION_TOOL_RESULT_KEY]: output };
  }

  async invoke(actor: AiActor, tool: AiCustomToolDescriptor, args: Record<string, unknown>, signal?: AbortSignal): Promise<AiCustomToolResult> {
    // Version handling: the reference this turn listed; anything else is not one of ours (the same answer as unknown).
    const ref = refOf(tool);
    if (!ref) return { ok: false, code: 'unknown_tool' };
    let gate;
    try {
      gate = await this.permission.assertCanRun(actor);
    } catch (error) {
      if (error instanceof LogicFunctionNotAvailableException) return { ok: false, code: 'denied' };
      throw error;
    }
    const ctx = aiTenantContext(actor);
    const record = await this.tenantContext.runInTenantContext(ctx, (m) => this.repository.findOwned(m, idsOf(actor), ref.functionId), { readOnly: true });
    // Gone, not the owner's, disabled, renamed or re-versioned since the turn listed it: the same answer as an unknown tool.
    if (!record || !ownedLiveEnabled(record, actor) || record.version !== ref.version || logicFunctionToolName(record.name) !== tool.name) return { ok: false, code: 'unknown_tool' };
    // The current schema of the reloaded record; the runner validates the input again against the re-parsed program.
    const schema = toolSchemaOf(record.toolInputSchema);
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

/** The descriptor's reference as this provider wrote it, or null (never trusted beyond its two typed fields). */
function refOf(tool: Pick<AiCustomToolDescriptor, 'ref'>): LogicFunctionToolRef | null {
  const ref = tool?.ref;
  if (!ref || typeof ref.functionId !== 'string' || !/^[0-9a-f-]{36}$/.test(ref.functionId) || !Number.isInteger(ref.version)) return null;
  return { functionId: ref.functionId, version: ref.version as number };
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
    record.isTool === true
  );
}

/** A saved function as a turn offers it, or null when its saved schema cannot be offered safely. */
export function descriptorOf(record: LogicFunctionRecord): AiCustomToolDescriptor | null {
  const name = logicFunctionToolName(record.name);
  if (!name.startsWith(LOGIC_FUNCTION_TOOL_PREFIX) || !AI_TOOL_NAME_PATTERN.test(name)) return null;
  const input = toolSchemaOf(record.toolInputSchema);
  if (!input) return null;
  // Owner-written text reaches the system prompt: one line, no control characters or markup, masked, bounded.
  const text = ownerText(record.description || record.name) || record.name;
  const summary = `${SUMMARY_PREFIX}${text}`.slice(0, AI_TOOL_MAX_DESCRIPTION_CHARS);
  return { name, summary, input, ref: { functionId: record.id, version: record.version } };
}

/**
 * The function's tool input schema (JSON Schema, derived by be-core from the program's declared parameters) → a STRICT
 * zod object (unknown keys refused), the model-facing argument check of a custom tool. The runner re-validates the input
 * against the re-parsed program on every run, so the stored schema is never the only check.
 * Types: string (≤ 500 characters), number (finite), boolean, object (a JSON object), array (a JSON array, ≤ 100 items).
 * A malformed schema, more than LOGIC_FUNCTION_LIMITS.toolParametersMax parameters, a malformed or forbidden name
 * (identity / status / SQL keys), a `required` name that is not a property, or an unknown type makes the tool unofferable
 * (null): it is never "fixed up" silently.
 */
export function toolSchemaOf(schema: LogicFunctionToolInputSchema | null | undefined): z.ZodObject | null {
  if (!schema || schema.type !== 'object' || schema.additionalProperties !== false || !schema.properties || typeof schema.properties !== 'object') return null;
  const names = Object.keys(schema.properties);
  const required = Array.isArray(schema.required) ? schema.required : null;
  if (!required || names.length > LOGIC_FUNCTION_LIMITS.toolParametersMax || required.some((r) => !names.includes(r))) return null;
  const shape: Record<string, z.ZodType> = {};
  for (const name of names) {
    if (name.length > LOGIC_FUNCTION_LIMITS.toolParameterNameMaxChars || !LOGIC_FUNCTION_TOOL_PARAMETER_NAME_PATTERN.test(name)) return null;
    if (AI_TOOL_FORBIDDEN_INPUT_KEYS.includes(name)) return null;
    const p = schema.properties[name];
    let field: z.ZodType;
    switch (p?.type) {
      case 'string':
        field = z.string().max(MAX_STRING_ARG_CHARS);
        break;
      case 'number':
        field = z.number().finite();
        break;
      case 'boolean':
        field = z.boolean();
        break;
      case 'object':
        field = z.record(z.string(), z.json());
        break;
      case 'array':
        field = z.array(z.json()).max(MAX_ARRAY_ARG_ITEMS);
        break;
      default:
        return null;
    }
    const description = typeof p.description === 'string' ? ownerText(p.description).slice(0, MAX_PARAMETER_DESCRIPTION_CHARS) : '';
    if (description) field = field.describe(description);
    shape[name] = required.includes(name) ? field : field.optional();
  }
  return z.strictObject(shape);
}

/** Owner-written text bound for the model: format / bidi / zero-width characters (\p{Cf}) removed, then the AI text guard. */
function ownerText(value: string): string {
  return sanitiseText(value.replace(/\p{Cf}/gu, ''));
}
