import { AI_PLAN_LIMITS, AiPlanStep, AiToolCallOutcome, AiToolCallSummary, AiToolParameterView, PermissionFlag, PermissionFlagType } from '@rab/shared';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { jsonSchema, tool, ToolSet } from 'ai';
import { z } from 'zod';

import { AuditAction, AuditService } from '../../../engine/core-modules/audit/audit.service';
import { PermissionsService } from '../../../engine/core-modules/permissions/permissions.service';
import { TenantContextService } from '../../../engine/core-modules/tenant/tenant-context.service';
import type {
  AiCustomToolAudit,
  AiCustomToolDescriptor,
  AiCustomToolResult,
  AiCustomToolSource,
  AiDefinedReadTool,
  AiLearnedTool,
  AiLearnToolsResult,
  AiPermissionChecker,
  AiToolCatalogueLine,
  AiToolDefinitionV2,
  AiToolRegistryContract,
  AiToolRunContextV2,
  AiTurnToolBinding,
  AiTurnToolBudget,
} from '../contracts/tools';
import { AiProposalService } from '../actions/ai-proposal.service';
import { AiInputRequestService } from '../services/ai-input-request.service';
import { ASK_QUESTION_DESCRIPTION, AiInputKind, askQuestionInput, REQUEST_FORM_DESCRIPTION, requestFormInput } from '../services/ai-input-spec';
import { AiAccessRevokedError, AiNotAvailableException } from '../exceptions/ai.exceptions';
import { proposeActionDescription, proposeActionJsonSchema } from './ai-propose-action';
import { wrapToolData } from '../prompt/system-prompt';
import { AiAccessService, AiActor, aiTenantContext, PLATFORM_NOT_READY } from '../services/ai-access.service';
import {
  EXECUTE_TOOL_DESCRIPTION,
  EXECUTE_TOOL_INPUT,
  EXECUTE_TOOL_JSON_SCHEMA,
  LEARN_TOOLS_DESCRIPTION,
  LEARN_TOOLS_INPUT,
  LEARN_TOOLS_JSON_SCHEMA,
  learnedToolOf,
  toolParametersOf,
  UPDATE_PLAN_DESCRIPTION,
  UPDATE_PLAN_INPUT,
  UPDATE_PLAN_JSON_SCHEMA,
} from './ai-meta-tools';
import { AiToolOutputRefused, jsonBytes, redactForModel, sanitiseText } from './ai-output-guard';
import { AiSessionPermissionChecker } from './ai-session-permission-checker';
import { suggestTools } from './ai-tool-suggest';
import {
  AI_ACCESS_FULL_RECHECK_MS,
  AI_CUSTOM_TOOL_MAX_ARGS_DEPTH,
  AI_CUSTOM_TOOL_REDACTION_FALLBACK,
  AI_MAX_CUSTOM_TOOLS_PER_TURN,
  AI_ACCESS_MAX_RECHECK_FAILURES,
  AI_EXECUTE_MAX_ARGS_BYTES,
  AI_MAX_LEARN_CALLS_PER_TURN,
  AI_MAX_TOOL_CALLS_PER_TURN,
  AI_TOOL_DEFAULT_MAX_ROWS,
  AI_TOOL_FORBIDDEN_INPUT_KEYS,
  AI_TOOL_MAX_DESCRIPTION_CHARS,
  AI_TOOL_MAX_OUTPUT_BYTES,
  AI_TOOL_MAX_ROWS_EXCEPTIONS,
  AI_READ_TOOL_LABELS,
  AI_UNAVAILABLE_TOOL_NAME,
} from './ai-tool.constants';
import { AI_TOOL_NAME_PATTERN, AiToolDefinition, AiToolExecutionContext } from './ai-tool.types';
import { toToolDefinition } from './define-tool.decorator';
import { AI_TOOL_CLASSES } from './index';
import { LOAD_SKILLS_TOOL, LoadSkillsTool, loadSkillsInputSchema } from '../skills/load-skills.tool';
import { deepFreeze, publishedInputSchema } from './ai-meta-tools';

/** 4w: the published JSON schema of `load_skills` (strict: `names`, 1..3 skill names). */
const LOAD_SKILLS_JSON_SCHEMA = publishedInputSchema(loadSkillsInputSchema);

/** A minimal run context (tests, `recordUnknownToolCall`). After 3w the runner uses `AiToolRunContextV2` with `forTurn`. */
export interface AiToolRunContext extends AiToolExecutionContext {
  calls: AiToolCallSummary[];
}

/** Audited outcome codes. The server-only codes (`not_offered`, `invalid_name`, `output_refused`) never reach a client. */
type AuditOutcome = AiToolCallOutcome | 'not_offered' | 'output_refused' | 'tool_failed';

const KNOWN_FLAGS = new Set<string>(Object.values(PermissionFlag));
const META_KEYS = { learn_tools: new Set(['names']), execute_tool: new Set(['name', 'args']), update_plan: new Set(['steps']) } as const;


/** Batch 3 S7: the published schemas of the two input pause tools (strict server-side; `pattern` stripped). */
const ASK_QUESTION_JSON_SCHEMA = publishedInputSchema(askQuestionInput);
const REQUEST_FORM_JSON_SCHEMA = publishedInputSchema(requestFormInput);

/**
 * The typed, allowlisted tool registry (Phase 1 docs/ai/PHASE1_PLAN.md; Phase 3 docs/ai/PHASE3_TWENTY_PLAN.md §2). The
 * model's choice is never trusted:
 *   registration — ONLY the reviewed `AI_READ_TOOLS` array (tools/index.ts, `AI_TOOL_CLASSES`), each class declaring its
 *                  contract with `@DefineTool()`; `validate()` refuses anything outside Phase 3 at boot (fail closed);
 *   discovery    — `forTurn` lists in the catalogue only the read tools whose ONE flag the user holds right now (read
 *                  from PostgreSQL); the SDK sees only the fixed meta tools (`execute_tool`, `learn_tools`);
 *   lookup       — `execute_tool` / `learn_tools` resolve names ONLY in this turn's permitted set: an unknown name and a
 *                  known-but-not-permitted name get the SAME `unknown_tool` answer (404-not-403), suggestions are drawn
 *                  only from permitted names, and the model's string is never echoed; the audit keeps the detail;
 *   input        — the strict Zod schema is re-applied on the server before every run (the ONLY inner check, rule 7.1);
 *   recheck      — immediately before running, the session, account, organisation, AI gates and the tool's flag are
 *                  re-read in a fresh transaction (revocation stops the whole turn); every 2 s the access fingerprint
 *                  (`binding.recheck`, on Phase 2's heartbeat at 3w), with a full re-check on change and every 15 s;
 *   execution    — the domain `assistant*` method, in its own short READ ONLY tenant transaction (crewflow_app, RLS);
 *   output       — `redactForModel`: allowlist, denylist refusal, masking, row bound, byte cap, wrapped as untrusted data;
 *   limits       — per turn: 12 tool executions, 3 `learn_tools` calls, 5 names per learn, 2 KB of arguments;
 *   audit        — one `ai.tool_called` / `ai.tool_denied` row per call (name, outcome, rows) in its own transaction.
 */
@Injectable()
export class AiToolRegistry implements AiToolRegistryContract {
  private readonly logger = new Logger('AiToolRegistry');
  private readonly definitions: readonly AiToolDefinition[];
  private readonly byName: ReadonlyMap<string, AiToolDefinition>;
  private readonly learned: ReadonlyMap<string, AiLearnedTool>;
  /** C1 (CD-9): each tool's human parameter list, derived once from its strict zod input. */
  private readonly parameters: ReadonlyMap<string, readonly AiToolParameterView[]>;
  /** Every distinct flag a registered tool declares (the discovery read). */
  private readonly toolFlags: readonly PermissionFlagType[];
  /** 5b: the write tools `propose_action` may name (from the proposal service; never their prepare / apply). */
  private readonly proposable: ReadonlyMap<string, { name: string; permission: PermissionFlagType; input: z.ZodType }>;
  /** Per-turn budgets for contexts that carry none (the Phase 1 runner). Keyed by the run object, never global. */
  private readonly budgets = new WeakMap<object, AiTurnToolBudget>();
  /** `update_plan` calls per turn (at most AI_PLAN_LIMITS.maxUpdatesPerTurn). */
  private readonly planUpdates = new WeakMap<object, number>();
  /** S7: which pause kind a turn used first (a turn proposes OR asks, never both; at most one question / form). */
  private readonly pauseKinds = new WeakMap<object, 'proposal' | 'input'>();
  /**
   * Apps / logic functions (be-exec): the ONE custom tool source (registered once at boot by the logic-function execution
   * module; none = no custom tools) and, per turn, the custom tools `forTurn` bound (keyed by the run object, never global).
   */
  private customSource: AiCustomToolSource | null = null;
  /** The registered source's naming, copied and frozen at registration (never re-read from the source). */
  private customNaming: Readonly<{ prefix: string; auditLabel: string; outputFields: readonly string[] }> | null = null;
  private readonly customTools = new WeakMap<object, ReadonlyMap<string, BoundCustomTool>>();

  constructor(
    @Inject(AI_TOOL_CLASSES) tools: readonly AiDefinedReadTool[],
    private readonly access: AiAccessService,
    private readonly audit: AuditService,
    private readonly tenantContext: TenantContextService,
    private readonly permissionsService: PermissionsService,
    // 4w: the `load_skills` meta tool's handler (skills/load-skills.tool.ts). It never imports the registry (T4-X1).
    private readonly loadSkills: LoadSkillsTool,
    // 5b: the write tools reach the model ONLY as `propose_action`, which creates a PENDING proposal and nothing else.
    // The registry sees the proposal service (names, flags, input schemas, createFromTool) — never a write definition.
    private readonly proposals: AiProposalService,
    // Batch 3 S7: `ask_question` / `request_form` write ONLY an input-request row (a question for the user); no domain write.
    private readonly inputs: AiInputRequestService,
  ) {
    this.definitions = AiToolRegistry.validate(tools.map((t) => toToolDefinition(t)));
    this.byName = new Map(this.definitions.map((d) => [d.name, d]));
    this.learned = new Map(this.definitions.map((d) => [d.name, learnedToolOf(d)]));
    this.parameters = new Map(this.definitions.map((d) => [d.name, Object.freeze(toolParametersOf(d))]));
    // Read-tool flags AND the write tools' flags (5b: which write tools `propose_action` may name for this user).
    this.proposable = new Map(proposals.proposableTools().map((t) => [t.name, t]));
    this.toolFlags = [...new Set([...this.definitions.map((d) => d.permission!), ...[...this.proposable.values()].map((t) => t.permission)])];
  }

  /**
   * Boot-time validation (fail closed: the API / Worker refuse to start on a bad definition). Phase 3 registers READ tools
   * only (`meta` tools are built in, `pause` / `write` wait for 5b) and every rule of DefineToolOptions is enforced here.
   */
  static validate(defs: readonly AiToolDefinition[]): readonly AiToolDefinition[] {
    const names = new Set<string>();
    for (const d of defs) {
      if (d.kind !== 'read') throw new Error(`AI tool ${d.name}: Phase 3 registers read tools only (${String(d.kind)} refused)`);
      if (!AI_TOOL_NAME_PATTERN.test(d.name) || names.has(d.name)) throw new Error(`AI tool name invalid or duplicated: ${d.name}`);
      if (!d.permission || d.outputKeys.length === 0 || d.maxRows < 1) throw new Error(`AI tool ${d.name}: permission, output allowlist and row bound are required`);
      if (!KNOWN_FLAGS.has(d.permission)) throw new Error(`AI tool ${d.name}: unknown permission flag ${d.permission}`);
      if (d.approval) throw new Error(`AI tool ${d.name}: an approval template is refused on a read tool`);
      if (!d.description || d.description.length > AI_TOOL_MAX_DESCRIPTION_CHARS) throw new Error(`AI tool ${d.name}: description required, at most ${AI_TOOL_MAX_DESCRIPTION_CHARS} characters`);
      if (!d.summary || d.summary.length > AI_TOOL_MAX_DESCRIPTION_CHARS || /[\r\n]/.test(d.summary)) throw new Error(`AI tool ${d.name}: one-line summary required, at most ${AI_TOOL_MAX_DESCRIPTION_CHARS} characters`);
      const rowCap = AI_TOOL_MAX_ROWS_EXCEPTIONS[d.name] ?? AI_TOOL_DEFAULT_MAX_ROWS;
      if (d.maxRows > rowCap) throw new Error(`AI tool ${d.name}: maxRows ${d.maxRows} exceeds ${rowCap}`);
      if (!Number.isInteger(d.maxBytes) || d.maxBytes < 1 || d.maxBytes > AI_TOOL_MAX_OUTPUT_BYTES) throw new Error(`AI tool ${d.name}: maxBytes must be 1..${AI_TOOL_MAX_OUTPUT_BYTES}`);
      if (!(d.input instanceof z.ZodObject) || d.input._zod.def.catchall?._zod.def.type !== 'never') throw new Error(`AI tool ${d.name}: input must be a strict zod object`);
      const forbidden = Object.keys(d.input.shape).filter((k) => AI_TOOL_FORBIDDEN_INPUT_KEYS.includes(k));
      if (forbidden.length) throw new Error(`AI tool ${d.name}: input may not declare ${forbidden.join(', ')}`);
      names.add(d.name);
    }
    return Object.freeze([...defs]);
  }

  /** Every registered tool (no schemas) — the admin view, Settings → AI → Tools (Phase 8) and tests. */
  catalogue(): Array<Pick<AiToolDefinitionV2, 'name' | 'kind' | 'permission' | 'maxRows' | 'maxBytes' | 'summary'> & { label: string; parameters: readonly AiToolParameterView[]; outputFields: readonly string[] }> {
    return this.definitions.map((d) => ({
      name: d.name,
      label: AI_READ_TOOL_LABELS[d.name] ?? d.name,
      kind: d.kind,
      permission: d.permission,
      maxRows: d.maxRows,
      maxBytes: d.maxBytes,
      summary: d.summary,
      parameters: this.parameters.get(d.name) ?? [],
      // Batch 3 (R-U2): the output allowlist (names only), as `learn_tools` shows it.
      outputFields: [...(d.outputKeys ?? [])],
    }));
  }

  /**
   * C1 (CD-8): the caller's PERMITTED read tools (`GET /ai/capabilities`, built by Agent 9): exactly `forTurn`'s filter,
   * the flags the user holds right now, read from PostgreSQL by `sessionChecker`; never a second registry or list.
   */
  async permittedCatalogue(actor: AiActor): Promise<Array<{ name: string; label: string; summary: string }>> {
    const checker = await this.sessionChecker(actor);
    return this.catalogueFor(checker.permissions()).map((l) => ({ name: l.name, label: AI_READ_TOOL_LABELS[l.name] ?? l.name, summary: l.summary }));
  }

  /** The system prompt's catalogue lines for a set of held flags: permitted read tools only, name-sorted, fixed text. */
  catalogueFor(held: ReadonlySet<PermissionFlagType>): AiToolCatalogueLine[] {
    return this.definitions
      .filter((d) => d.permission && held.has(d.permission))
      .map((d) => ({ name: d.name, summary: d.summary }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * The session `AiPermissionChecker` for a Worker-rebuilt actor: the tool flags it holds RIGHT NOW, read from PostgreSQL
   * in the user's own tenant context (never the JWT, job data or the actor's cached set).
   */
  async sessionChecker(actor: AiActor): Promise<AiSessionPermissionChecker> {
    const ctx = aiTenantContext(actor);
    const held = await this.tenantContext.runInTenantContext(ctx, async (m) => {
      const out = new Set<PermissionFlagType>();
      for (const flag of this.toolFlags) if (await this.permissionsService.userHasPermissionTx(m, ctx, flag)) out.add(flag);
      return out;
    });
    return new AiSessionPermissionChecker(actor, this.access, held);
  }

  /**
   * The ONLY entry point the runner uses after 3w (contract `AiTurnToolBinding`): the catalogue (permitted read tools,
   * name-sorted, for `buildSystemPrompt`), the fixed name-sorted SDK set of meta tools, this turn's permitted names, and
   * `recheck()` for the 2 s heartbeat. The baseline fingerprint is taken here; if it cannot be read the turn does not start.
   */
  async forTurn(run: AiToolRunContextV2, checker: AiPermissionChecker): Promise<AiTurnToolBinding> {
    const held = checker.permissions();
    const builtIn = this.catalogueFor(held);
    // Apps / logic functions: the owner's own enabled functions, fresh for this turn, ADDED under `fn_*` (never replacing
    // a built-in). Each call re-checks the function by id, so a disable / delete / rename mid-turn refuses the call.
    const custom = run.mode === 'interactive' ? await this.customToolsFor(run.actor) : [];
    this.customTools.set(run, new Map(custom.map((b) => [b.tool.name, b])));
    const catalogue = Object.freeze(
      [...builtIn, ...custom.map((b) => ({ name: b.tool.name, summary: b.tool.summary }))].sort((a, b) => a.name.localeCompare(b.name)).map((l) => Object.freeze(l)),
    );
    const permitted: ReadonlySet<string> = new Set(catalogue.map((l) => l.name));
    const catalogued = [...new Set(builtIn.map((l) => this.byName.get(l.name)!.permission!))];
    const state = { last: await checker.fingerprint(), lastFull: Date.now(), failures: 0, inFlight: null as Promise<void> | null, stopped: false };

    const fail = (): void => {
      state.failures += 1;
      if (state.failures >= AI_ACCESS_MAX_RECHECK_FAILURES) {
        state.stopped = true;
        run.abortTurn('service_unavailable');
        throw new AiAccessRevokedError(PLATFORM_NOT_READY);
      }
    };
    const tick = async (): Promise<void> => {
      let fingerprint: string;
      try {
        fingerprint = await checker.fingerprint();
      } catch {
        fail();
        return;
      }
      if (fingerprint === state.last && Date.now() - state.lastFull < AI_ACCESS_FULL_RECHECK_MS) {
        state.failures = 0;
        return;
      }
      try {
        // Changed (or 15 s since the last full check): the FULL check, once per catalogued flag — losing any catalogued
        // tool's flag stops the turn; the permitted set never grows mid-turn.
        if (catalogued.length === 0) await checker.assertStillAllowed();
        for (const flag of catalogued) await checker.assertStillAllowed(flag);
      } catch (error) {
        if (error instanceof AiAccessRevokedError) {
          state.stopped = true;
          run.abortTurn(error.reason === PLATFORM_NOT_READY ? 'service_unavailable' : 'access_revoked');
          throw error;
        }
        fail();
        return;
      }
      state.failures = 0;
      state.last = fingerprint;
      state.lastFull = Date.now();
    };
    const recheck = async (): Promise<void> => {
      if (state.stopped) throw new AiAccessRevokedError('stopped');
      if (state.inFlight) return; // never overlaps itself
      state.inFlight = tick().finally(() => {
        state.inFlight = null;
      });
      return state.inFlight;
    };

    // Once a recheck stopped the turn, no further tool call of this binding runs (fail closed).
    const guard = (): void => {
      if (state.stopped) throw new Error('tool not permitted');
    };
    const permittedWrites = this.permittedWriteTools(held);
    const executors: Record<string, (raw: unknown, options?: { toolCallId?: string; abortSignal?: AbortSignal }) => Promise<unknown>> = {
      execute_tool: async (raw, options) => this.executeByName(run, checker, permitted, raw, guard, options?.abortSignal),
      learn_tools: async (raw) => this.learn(run, checker, permitted, raw, guard),
      update_plan: async (raw) => this.updatePlan(run, raw, guard),
      // 4w: the skill text tool. NOT through the record guard / 8–16 KB byte cap: its own guard (guardSkillContent) and the
      // 24,000-character turn budget bound it (Agent 4, C3); the handler records and audits itself (names only).
      load_skills: async (raw) => {
        guard();
        return this.loadSkills.execute(run, checker, raw);
      },
      // 5b: a pause tool. It writes NOTHING but a PENDING proposal (AiProposalService.createFromTool: strict re-parse, the
      // write tool's own flag re-checked, prepare() in a READ ONLY transaction, idempotent per tool call). The turn then
      // stops; a person decides in Crewflow; a continuation turn sees only the server-written result.
      propose_action: async (raw, options) => {
        guard();
        return this.proposeAction(run, permittedWrites, raw, options?.toolCallId);
      },
      // Batch 3 S7: the input pause tools. They write ONLY the question (an ai_input_request row); the turn then pauses
      // `waiting_for_input`; the user's answer feeds a continuation turn as wrapped, untrusted data. Interactive only.
      ask_question: async (raw, options) => {
        guard();
        return this.askUser(run, 'question', raw, options?.toolCallId);
      },
      request_form: async (raw, options) => {
        guard();
        return this.askUser(run, 'form', raw, options?.toolCallId);
      },
    };
    // The ONE list of SDK tools (`sdkToolDefinitions`), each bound to this turn's executor. `propose_action` is offered
    // only in an interactive turn and only with the write tools this user may use (never in agent mode before EX-3).
    const toolSet: ToolSet = {};
    const interactive = run.mode === 'interactive';
    for (const [name, definition] of Object.entries(this.sdkToolDefinitions(interactive ? [...permittedWrites] : [], { inputs: interactive }))) {
      const execute = executors[name];
      if (!execute) throw new Error(`AI tool ${name}: no executor`);
      toolSet[name] = { ...definition, execute: async (raw: unknown, options?: { toolCallId?: string }) => execute(raw, options) } as ToolSet[string];
    }
    return { catalogue, toolSet, permitted, recheck };
  }

  /**
   * The SDK tools a turn offers the model (3w: the fixed meta tools; 4w adds `load_skills`, 5b `propose_action`):
   * description + published JSON schema only, name-sorted, NEVER an `execute`. `forTurn` binds each to this turn's
   * executor; the Settings prompt preview sizes and scans exactly these (it never executes anything).
   */
  sdkToolDefinitions(writeToolNames: readonly string[] = [], opts: { inputs?: boolean } = {}): ToolSet {
    const writes = writeToolNames.filter((n) => this.proposable.has(n)).sort();
    // Batch 3 S7: the input pause tools are offered in every INTERACTIVE turn (never an agent run). Default on: the
    // Settings prompt preview shows what an interactive turn sends.
    const inputs = opts.inputs !== false;
    return {
      ...(inputs ? { ask_question: tool({ description: ASK_QUESTION_DESCRIPTION, inputSchema: jsonSchema(structuredClone(ASK_QUESTION_JSON_SCHEMA) as JsonSchemaInput) }) } : {}),
      execute_tool: tool({ description: EXECUTE_TOOL_DESCRIPTION, inputSchema: jsonSchema(structuredClone(EXECUTE_TOOL_JSON_SCHEMA) as JsonSchemaInput) }),
      learn_tools: tool({ description: LEARN_TOOLS_DESCRIPTION, inputSchema: jsonSchema(structuredClone(LEARN_TOOLS_JSON_SCHEMA) as JsonSchemaInput) }),
      load_skills: tool({ description: LOAD_SKILLS_TOOL.description, inputSchema: jsonSchema(structuredClone(LOAD_SKILLS_JSON_SCHEMA) as JsonSchemaInput) }),
      ...(writes.length
        ? { propose_action: tool({ description: proposeActionDescription(writes, (n) => this.proposable.get(n)!.input), inputSchema: jsonSchema(proposeActionJsonSchema(writes) as JsonSchemaInput) }) }
        : {}),
      ...(inputs ? { request_form: tool({ description: REQUEST_FORM_DESCRIPTION, inputSchema: jsonSchema(structuredClone(REQUEST_FORM_JSON_SCHEMA) as JsonSchemaInput) }) } : {}),
      update_plan: tool({ description: UPDATE_PLAN_DESCRIPTION, inputSchema: jsonSchema(structuredClone(UPDATE_PLAN_JSON_SCHEMA) as JsonSchemaInput) }),
    };
  }

  /** 5b: the write tools a holder of `held` may PROPOSE (name-sorted). Never executed by the model. */
  permittedWriteTools(held: ReadonlySet<PermissionFlagType>): ReadonlySet<string> {
    return new Set([...this.proposable.values()].filter((t) => held.has(t.permission)).map((t) => t.name).sort());
  }

  /** Every permission flag a registered tool needs (read tools AND the write tools `propose_action` may name). */
  allToolFlags(): readonly PermissionFlagType[] {
    return this.toolFlags;
  }

  /**
   * Apps / logic functions (be-exec): registers THE custom tool source. Accepted once; a second registration is a boot
   * error (fail closed: no module can silently replace the source). The source can only ADD `fn_*` tools to a turn of
   * their owner; built-in definitions stay frozen and are never reachable through it.
   */
  registerCustomToolSource(source: AiCustomToolSource): void {
    if (this.customSource) throw new Error('AI custom tool source already registered');
    // The source's naming is checked once here (a boot error, fail closed): its prefix can never be a prefix of a
    // built-in, proposable or SDK tool name, and its audit label is a fixed tool-like word outside that prefix.
    const naming = source.naming;
    const taken = [...this.byName.keys(), ...this.proposable.keys(), ...META_TOOL_NAMES];
    const prefixOk = typeof naming?.prefix === 'string' && /^[a-z][a-z0-9]{0,15}_$/.test(naming.prefix) && !taken.some((n) => n.startsWith(naming.prefix));
    const label = naming?.auditLabel;
    const labelOk = typeof label === 'string' && AI_TOOL_NAME_PATTERN.test(label) && prefixOk && !label.startsWith(naming.prefix) && !taken.includes(label);
    const fields = naming?.outputFields;
    const fieldsOk = Array.isArray(fields) && fields.length >= 1 && fields.length <= 5 && fields.every((f) => typeof f === 'string' && AI_TOOL_NAME_PATTERN.test(f));
    if (!prefixOk || !labelOk || !fieldsOk) throw new Error('AI custom tool source naming refused');
    this.customSource = source;
    this.customNaming = Object.freeze({ prefix: naming.prefix, auditLabel: label, outputFields: Object.freeze([...fields]) });
  }

  /**
   * The fixed audit label for a name under the custom prefix (a private custom tool name), else null: the registered
   * source's naming, or, with none registered, the fail-closed redaction fallback (never the name itself).
   */
  private customAuditLabelFor(name: string): string | null {
    const naming = this.customNaming ?? AI_CUSTOM_TOOL_REDACTION_FALLBACK;
    return name.startsWith(naming.prefix) ? naming.auditLabel : null;
  }

  /**
   * Apps / logic functions (be-exec): a READ-ONLY view of one built-in read tool, for the logic-function ReadPort (a
   * permitted Crewflow lookup runs the same reviewed tool: its flag, strict input, domain `assistant*` read in its own
   * READ ONLY tenant transaction, and output allowlist). Unknown name: undefined. Never a write tool, never mutable.
   */
  readLookup(name: string): Readonly<Pick<AiToolDefinition, 'name' | 'permission' | 'input' | 'outputKeys' | 'maxRows' | 'maxBytes' | 'limits' | 'run'>> | undefined {
    const def = this.byName.get(name);
    if (!def || def.kind !== 'read' || !def.permission) return undefined;
    return Object.freeze({ name: def.name, permission: def.permission, input: def.input, outputKeys: def.outputKeys, maxRows: def.maxRows, maxBytes: def.maxBytes, limits: def.limits, run: def.run });
  }

  /**
   * The actor's custom tools for ONE turn, read fresh from the source (no cache: a disable, rename or delete shows in the
   * next turn, and every call re-checks by id). Only well-formed names under the source's prefix that collide with
   * nothing, with a safe audit identity, are kept, at most AI_MAX_CUSTOM_TOOLS_PER_TURN. A source error offers none (the
   * turn still runs with the built-in tools).
   */
  private async customToolsFor(actor: AiActor): Promise<readonly BoundCustomTool[]> {
    const source = this.customSource;
    const naming = this.customNaming;
    if (!source || !naming) return [];
    let listed: readonly AiCustomToolDescriptor[];
    try {
      listed = await source.listFor(actor);
    } catch {
      this.logger.warn('custom tool source failed; the turn offers no custom tools');
      return [];
    }
    const out: BoundCustomTool[] = [];
    const seen = new Set<string>();
    for (const t of listed) {
      if (out.length >= AI_MAX_CUSTOM_TOOLS_PER_TURN) break;
      if (typeof t?.name !== 'string' || !t.name.startsWith(naming.prefix) || !AI_TOOL_NAME_PATTERN.test(t.name)) continue;
      if (seen.has(t.name) || this.byName.has(t.name) || this.proposable.has(t.name) || META_TOOL_NAMES.has(t.name)) continue;
      if (typeof t.summary !== 'string' || !t.summary || t.summary.length > AI_TOOL_MAX_DESCRIPTION_CHARS || /[\r\n]/.test(t.summary)) continue;
      if (!(t.input instanceof z.ZodObject) || t.input._zod.def.catchall?._zod.def.type !== 'never') continue;
      if (Object.keys(t.input.shape).some((k) => AI_TOOL_FORBIDDEN_INPUT_KEYS.includes(k))) continue;
      const tool = Object.freeze({ ...t, ref: Object.freeze({ ...t.ref }) });
      const audit = safeCustomAudit(source, tool, naming.auditLabel);
      if (!audit) continue;
      // A schema the published-schema conversion cannot handle is that tool's problem only: it is not offered.
      let learned: AiLearnedTool;
      try {
        learned = learnedCustomToolOf(tool, naming.outputFields);
      } catch {
        continue;
      }
      seen.add(t.name);
      out.push(Object.freeze({ tool, audit, learned }));
    }
    return out;
  }

  /**
   * 5b `propose_action`: the tool name must be one of THIS turn's permitted write tools (the enum the model was given,
   * re-checked here), then `createFromTool` does everything else. Recorded as a `pause` call, streamed as a `proposal`
   * event (server-written summary + id), audited by the proposal service itself (`ai.proposal_created`).
   */
  private async proposeAction(run: AiToolRunContextV2, permitted: ReadonlySet<string>, raw: unknown, toolCallId: string | undefined): Promise<unknown> {
    run.emit?.toolStarted('propose_action');
    const budget = this.budgetOf(run);
    budget.toolCalls += 1;
    const finish = (outcome: AiToolCallOutcome) => {
      this.record(run, 'propose_action', outcome, null, 'pause');
      run.emit?.toolFinished('propose_action', outcome, null);
    };
    if (budget.toolCalls > AI_MAX_TOOL_CALLS_PER_TURN) {
      finish('tool_call_limit');
      return wrapToolData('propose_action', { error: 'tool_call_limit' });
    }
    const name = raw && typeof raw === 'object' ? (raw as Record<string, unknown>).tool : undefined;
    if (typeof name !== 'string' || !permitted.has(name) || typeof toolCallId !== 'string') {
      finish('invalid_input');
      return wrapToolData('propose_action', { error: 'invalid_input', issues: ['tool'] });
    }
    // S7: a turn proposes OR asks the user, never both (one continuation per paused turn).
    if (this.pauseKinds.get(run) === 'input') {
      finish('tool_call_limit');
      return wrapToolData('propose_action', { error: 'one_pause_per_turn' });
    }
    // Claimed before the await, so a question asked in parallel in the same step is refused; released again if this was
    // the turn's first pause attempt and it created nothing.
    const claimedBefore = this.pauseKinds.get(run);
    this.pauseKinds.set(run, 'proposal');
    const ids = { turnId: run.turnId, conversationId: run.conversationId, organisationId: run.actor.organisationId, workspaceId: run.actor.workspaceId, userId: run.actor.userId };
    let out: Awaited<ReturnType<AiProposalService['createFromTool']>>;
    try {
      out = await this.proposals.createFromTool(ids, { toolCallId, input: raw }, run.mode);
    } catch (error) {
      finish('denied');
      if (error instanceof AiNotAvailableException) run.abortTurn('access_revoked');
      throw new Error('tool not permitted');
    }
    if ('status' in out) {
      finish('ok');
      run.emit?.proposal?.({ proposalId: out.proposalId, summary: out.summary });
      return wrapToolData('propose_action', { status: out.status, proposalId: out.proposalId, summary: out.summary });
    }
    if (claimedBefore === undefined) this.pauseKinds.delete(run);
    finish(out.error === 'proposal_limit' ? 'tool_call_limit' : 'invalid_input');
    return wrapToolData('propose_action', out);
  }

  /**
   * Batch 3 S7 `ask_question` / `request_form`: interactive turns only (never offered, and refused, in an agent run);
   * one question or form per turn and never in a turn that proposed; then `AiInputRequestService.createFromTool` (strict
   * parse, sanitising, the personal-data refusal, the turn must be running). Recorded as a `pause` call; streamed as an
   * `input_request` event (ids only); the turn then pauses `waiting_for_input`. Audited by the service (ids, counts).
   */
  private async askUser(run: AiToolRunContextV2, kind: AiInputKind, raw: unknown, toolCallId: string | undefined): Promise<unknown> {
    const name = kind === 'question' ? 'ask_question' : 'request_form';
    run.emit?.toolStarted(name);
    const budget = this.budgetOf(run);
    budget.toolCalls += 1;
    const finish = (outcome: AiToolCallOutcome) => {
      this.record(run, name, outcome, null, 'pause');
      run.emit?.toolFinished(name, outcome, null);
    };
    if (run.mode !== 'interactive') {
      finish('denied');
      throw new Error('tool not permitted');
    }
    if (budget.toolCalls > AI_MAX_TOOL_CALLS_PER_TURN) {
      finish('tool_call_limit');
      return wrapToolData(name, { error: 'tool_call_limit' });
    }
    if (this.pauseKinds.has(run) || typeof toolCallId !== 'string') {
      const limited = this.pauseKinds.has(run);
      finish(limited ? 'tool_call_limit' : 'invalid_input');
      return wrapToolData(name, { error: limited ? 'one_pause_per_turn' : 'invalid_input' });
    }
    this.pauseKinds.set(run, 'input');
    const ids = { turnId: run.turnId, conversationId: run.conversationId, organisationId: run.actor.organisationId, workspaceId: run.actor.workspaceId, userId: run.actor.userId };
    let out: Awaited<ReturnType<AiInputRequestService['createFromTool']>>;
    try {
      out = await this.inputs.createFromTool(ids, { toolCallId, kind, input: raw }, run.mode);
    } catch (error) {
      finish('denied');
      if (error instanceof AiNotAvailableException) run.abortTurn('access_revoked');
      throw new Error('tool not permitted');
    }
    if ('status' in out) {
      finish('ok');
      run.emit?.inputRequest?.({ requestId: out.requestId, inputKind: kind });
      return wrapToolData(name, { status: out.status, requestId: out.requestId });
    }
    // An invalid question may be asked again (the model sees issue paths only); the turn is not paused.
    if (out.error === 'invalid_input') this.pauseKinds.delete(run);
    finish(out.error === 'input_request_limit' ? 'tool_call_limit' : 'invalid_input');
    return wrapToolData(name, out);
  }

  /**
   * `learn_tools`: for each requested name IN THIS TURN'S PERMITTED SET, the frozen description + published schema + output
   * fields + limits. Any other name (unknown or not permitted, identically) is reported by its POSITION with suggestions
   * from permitted names only — the model's string is never echoed. ≤ 3 calls per turn; a full access re-check first.
   */
  async learn(run: AiToolRunContextV2, checker: AiPermissionChecker, permitted: ReadonlySet<string>, raw: unknown, guard?: () => void): Promise<unknown> {
    guard?.();
    const budget = this.budgetOf(run);
    budget.learnCalls += 1;
    if (budget.learnCalls > AI_MAX_LEARN_CALLS_PER_TURN) {
      this.record(run, 'learn_tools', 'tool_call_limit', null, 'meta');
      await this.auditCall(run, AuditAction.AI_TOOL_DENIED, 'learn_tools', 'tool_call_limit', null).catch(() => undefined);
      return wrapToolData('learn_tools', { error: 'tool_call_limit' });
    }
    const parsed = LEARN_TOOLS_INPUT.safeParse(raw);
    if (!parsed.success) {
      this.record(run, 'learn_tools', 'invalid_input', null, 'meta');
      await this.auditCall(run, AuditAction.AI_TOOL_DENIED, 'learn_tools', 'invalid_input', null).catch(() => undefined);
      return wrapToolData('learn_tools', { error: 'invalid_input', issues: safeIssues(parsed.error, META_KEYS.learn_tools) });
    }
    try {
      await checker.assertStillAllowed();
    } catch (error) {
      this.record(run, 'learn_tools', 'denied', null, 'meta');
      await this.auditCall(run, AuditAction.AI_TOOL_DENIED, 'learn_tools', 'denied', null).catch(() => undefined);
      if (error instanceof AiAccessRevokedError) run.abortTurn('access_revoked');
      throw new Error('tool not permitted');
    }
    const result: AiLearnToolsResult = { tools: [], unknown: [] };
    const learnedNames: string[] = [];
    const unknownNames: string[] = [];
    const custom = this.customTools.get(run);
    parsed.data.names.forEach((name, index) => {
      const bound = permitted.has(name) ? custom?.get(name) : undefined;
      const entry = bound ? bound.learned : permitted.has(name) ? this.learned.get(name) : undefined;
      if (entry && !result.tools.some((t) => t.name === entry.name)) {
        result.tools.push(entry);
        learnedNames.push(bound ? bound.audit.learned : name);
      } else if (!entry) {
        result.unknown.push({ index, suggestions: suggestTools(name, permitted) });
        const label = this.customAuditLabelFor(name);
        unknownNames.push(this.byName.has(name) ? `${name}:denied` : label ? `${label}:not_offered` : `${name}:not_offered`);
      }
    });
    const payload = wrapToolData('learn_tools', result);
    if (jsonBytes(payload) > AI_TOOL_MAX_OUTPUT_BYTES) {
      this.record(run, 'learn_tools', 'output_too_large', null, 'meta');
      await this.auditCall(run, AuditAction.AI_TOOL_CALLED, 'learn_tools', 'output_too_large', null).catch(() => undefined);
      return wrapToolData('learn_tools', { error: 'output_too_large' });
    }
    this.record(run, 'learn_tools', 'ok', result.tools.length, 'meta');
    await this.auditCall(run, AuditAction.AI_TOOL_CALLED, 'learn_tools', 'ok', result.tools.length, { learned: learnedNames, unknown: unknownNames }).catch(() => undefined);
    return payload;
  }

  /**
   * `execute_tool`: the outer strict parse, then the name looked up ONLY in this turn's permitted set (unknown and not
   * permitted: the same `unknown_tool` answer, the model's string never echoed, no service call), then the same server
   * path as a direct call (`runTool`). Recorded and streamed under the inner name when permitted, else `unavailable_tool`.
   */
  async executeByName(run: AiToolRunContextV2, checker: AiPermissionChecker, permitted: ReadonlySet<string>, raw: unknown, guard?: () => void, signal?: AbortSignal): Promise<unknown> {
    guard?.();
    const rawName = raw && typeof raw === 'object' ? (raw as Record<string, unknown>).name : undefined;
    const bound = typeof rawName === 'string' && permitted.has(rawName) ? this.customTools.get(run)?.get(rawName) : undefined;
    if (bound) return this.executeCustom(run, checker, bound, raw, signal);
    const def = typeof rawName === 'string' && permitted.has(rawName) ? this.byName.get(rawName) : undefined;
    const shown = def?.name ?? AI_UNAVAILABLE_TOOL_NAME;
    // A name under the custom source's prefix that is not one of THIS turn's custom tools (disabled, renamed, recalled from
    // an earlier turn, guessed) is still a member's private name: audit rows carry the source's fixed label, as learn_tools does.
    const auditName = typeof rawName !== 'string' || !AI_TOOL_NAME_PATTERN.test(rawName) ? 'invalid_name' : (this.customAuditLabelFor(rawName) ?? rawName);
    run.emit?.toolStarted(shown);
    const finish = (outcome: AiToolCallOutcome, rows: number | null) => run.emit?.toolFinished(shown, outcome, rows);

    const budget = this.budgetOf(run);
    budget.toolCalls += 1;
    if (budget.toolCalls > AI_MAX_TOOL_CALLS_PER_TURN) {
      this.record(run, shown, 'tool_call_limit', null, def ? 'read' : undefined);
      finish('tool_call_limit', null);
      await this.auditCall(run, AuditAction.AI_TOOL_DENIED, auditName, 'tool_call_limit', null).catch(() => undefined);
      return wrapToolData('execute_tool', { error: 'tool_call_limit' });
    }
    const parsed = EXECUTE_TOOL_INPUT.safeParse(raw);
    if (!parsed.success) {
      this.record(run, shown, 'invalid_input', null, def ? 'read' : undefined);
      finish('invalid_input', null);
      await this.auditCall(run, AuditAction.AI_TOOL_DENIED, auditName, 'invalid_input', null).catch(() => undefined);
      return wrapToolData(def?.name ?? 'execute_tool', { error: 'invalid_input', issues: safeIssues(parsed.error, META_KEYS.execute_tool) });
    }
    if (!def) {
      this.record(run, shown, 'unknown_tool', null);
      finish('unknown_tool', null);
      // Server-side detail only: whether the name exists at all ('denied') or not ('not_offered').
      await this.auditCall(run, AuditAction.AI_TOOL_DENIED, auditName, this.byName.has(parsed.data.name) ? 'denied' : 'not_offered', null).catch(() => undefined);
      return wrapToolData('execute_tool', { error: 'unknown_tool', suggestions: suggestTools(parsed.data.name, permitted) });
    }
    const out = await this.runTool(def, parsed.data.args, run, { meta: true, recheck: (flag) => checker.assertStillAllowed(flag), finish });
    return out;
  }

  /**
   * Apps / logic functions (be-exec): `execute_tool` naming one of THIS turn's custom tools. Same budget, outer strict
   * parse and audit as a built-in call; then the saved parameter schema (strict, unknown keys refused) is the argument
   * check, the full access re-check runs, and the source re-checks the function (owner, enabled, version, every lookup
   * flag) before evaluating. Model output and arguments are untrusted throughout; the result goes through the same
   * output guard (`redactForModel`: denylist refusal, masking, row and byte bounds), wrapped under `result`.
   */
  private async executeCustom(run: AiToolRunContextV2, checker: AiPermissionChecker, bound: BoundCustomTool, raw: unknown, signal?: AbortSignal): Promise<unknown> {
    const { tool } = bound;
    const source = this.customSource!;
    // The tool's name is the owner's private text: audit rows carry the source's fixed label and safe ids, never it.
    const audited = { label: this.customNaming!.auditLabel, extra: bound.audit.extra };
    run.emit?.toolStarted(tool.name);
    const finish = (outcome: AiToolCallOutcome, rows: number | null) => run.emit?.toolFinished(tool.name, outcome, rows);
    const refuse = async (outcome: AiToolCallOutcome, auditOutcome: AuditOutcome, payload: Record<string, unknown>): Promise<unknown> => {
      this.record(run, tool.name, outcome, null, 'read');
      finish(outcome, null);
      await this.auditCall(run, AuditAction.AI_TOOL_DENIED, audited.label, auditOutcome, null, audited.extra).catch(() => undefined);
      return wrapToolData(tool.name, payload);
    };
    const budget = this.budgetOf(run);
    budget.toolCalls += 1;
    if (budget.toolCalls > AI_MAX_TOOL_CALLS_PER_TURN) return refuse('tool_call_limit', 'tool_call_limit', { error: 'tool_call_limit' });
    // The model's arguments are bounded (depth and size, iteratively) before any parser sees them, and both parses are
    // guarded: a throw (a RangeError from a recursive schema, a schema bug) is the same fail-closed invalid_input.
    let issues: string[] | null = null;
    let args: Record<string, unknown> | null = null;
    if (!withinCustomArgsBounds(raw)) issues = [];
    else {
      try {
        const outer = EXECUTE_TOOL_INPUT.safeParse(raw);
        if (!outer.success) issues = safeIssues(outer.error, META_KEYS.execute_tool);
        else {
          const parsed = tool.input.safeParse(outer.data.args);
          if (parsed.success) args = parsed.data as Record<string, unknown>;
          else issues = safeIssues(parsed.error, new Set(Object.keys((tool.input as z.ZodObject).shape)));
        }
      } catch {
        issues = [];
      }
    }
    if (issues !== null || args === null) return refuse('invalid_input', 'invalid_input', { error: 'invalid_input', issues: issues ?? [] });
    try {
      await checker.assertStillAllowed();
    } catch (error) {
      this.record(run, tool.name, 'denied', null, 'read');
      finish('denied', null);
      await this.auditCall(run, AuditAction.AI_TOOL_DENIED, audited.label, 'denied', null, audited.extra).catch(() => undefined);
      if (error instanceof AiAccessRevokedError) run.abortTurn('access_revoked');
      throw new Error('tool not permitted');
    }
    let result: AiCustomToolResult;
    try {
      result = await source.invoke(run.actor, tool, args, signal);
    } catch {
      result = { ok: false, code: 'tool_failed' };
    }
    if (!result.ok) {
      // A function that is gone, disabled, renamed or re-versioned answers exactly like an unknown tool (404-not-403).
      if (result.code === 'unknown_tool') return refuse('unknown_tool', 'not_offered', { error: 'unknown_tool', suggestions: [] });
      if (result.code === 'invalid_input') return refuse('invalid_input', 'invalid_input', { error: 'invalid_input', issues: [] });
      if (result.code === 'tool_call_limit') return refuse('tool_call_limit', 'tool_call_limit', { error: 'tool_call_limit' });
      if (result.code === 'denied') return refuse('denied', 'denied', { error: 'tool_failed' });
      this.record(run, tool.name, 'error', null, 'read');
      finish('error', null);
      await this.auditCall(run, AuditAction.AI_TOOL_CALLED, audited.label, 'error', null, audited.extra).catch(() => undefined);
      return wrapToolData(tool.name, { error: 'tool_failed' });
    }
    try {
      const wrapped = source.wrapOutput(result.output);
      // Generic shape check on the source's wrapping: a plain object with no key outside its declared output fields.
      if (!wrapped || typeof wrapped !== 'object' || Array.isArray(wrapped) || Object.keys(wrapped).some((k) => !this.customNaming!.outputFields.includes(k))) {
        throw new AiToolOutputRefused('custom tool output shape');
      }
      const redacted = redactForModel(wrapped, { name: tool.name, outputKeys: [...objectKeysOf(wrapped)], maxRows: AI_TOOL_DEFAULT_MAX_ROWS });
      if (!redacted.ok) {
        this.record(run, tool.name, 'output_too_large', null, 'read');
        finish('output_too_large', null);
        await this.auditCall(run, AuditAction.AI_TOOL_CALLED, audited.label, 'output_too_large', null, audited.extra).catch(() => undefined);
        return wrapToolData(tool.name, { error: 'output_too_large' });
      }
      this.record(run, tool.name, 'ok', redacted.rows, 'read');
      finish('ok', redacted.rows);
      await this.auditCall(run, AuditAction.AI_TOOL_CALLED, audited.label, 'ok', redacted.rows, redacted.truncated ? { ...audited.extra, truncated: true } : audited.extra);
      return redacted.payload;
    } catch (error) {
      const outcome = error instanceof AiToolOutputRefused ? 'output_refused' : 'tool_failed';
      this.logger.warn(`custom tool failed for turn ${run.turnId}: ${outcome}`);
      this.record(run, tool.name, 'error', null, 'read');
      finish('error', null);
      await this.auditCall(run, AuditAction.AI_TOOL_CALLED, audited.label, outcome === 'tool_failed' ? 'error' : outcome, null, audited.extra).catch(() => undefined);
      return wrapToolData(tool.name, { error: 'tool_failed' });
    }
  }

  /**
   * `update_plan` (C1 CD-7): masks and records an informational checklist; no permission, no data access, no domain call.
   * At most 6 updates per turn AND each counted in the per-turn tool-call cap. Stored on the turn's call summary (`plan`)
   * and streamed as a `plan` event through the emitter. The result never says "approved".
   */
  async updatePlan(run: AiToolRunContextV2, raw: unknown, guard?: () => void): Promise<unknown> {
    guard?.();
    const budget = this.budgetOf(run);
    budget.toolCalls += 1;
    const updates = (this.planUpdates.get(run) ?? 0) + 1;
    this.planUpdates.set(run, updates);
    if (budget.toolCalls > AI_MAX_TOOL_CALLS_PER_TURN || updates > AI_PLAN_LIMITS.maxUpdatesPerTurn) {
      this.record(run, 'update_plan', 'tool_call_limit', null, 'meta');
      await this.auditCall(run, AuditAction.AI_TOOL_DENIED, 'update_plan', 'tool_call_limit', null).catch(() => undefined);
      return wrapToolData('update_plan', { error: 'tool_call_limit' });
    }
    const parsed = UPDATE_PLAN_INPUT.safeParse(raw);
    if (!parsed.success) {
      this.record(run, 'update_plan', 'invalid_input', null, 'meta');
      await this.auditCall(run, AuditAction.AI_TOOL_DENIED, 'update_plan', 'invalid_input', null).catch(() => undefined);
      return wrapToolData('update_plan', { error: 'invalid_input', issues: safeIssues(parsed.error, META_KEYS.update_plan) });
    }
    // Plain text only: control characters and markup stripped, emails / phones / NI / account-like numbers masked.
    const steps: AiPlanStep[] = parsed.data.steps.map((st) => ({ label: sanitiseText(st.label).slice(0, AI_PLAN_LIMITS.labelMaxChars), status: st.status }));
    const offset = run.emit?.offset();
    run.calls.push({ name: 'update_plan', outcome: 'ok', rows: steps.length, kind: 'meta', plan: steps, ...(offset ? { offset } : {}) });
    run.emit?.plan?.(steps);
    await this.auditCall(run, AuditAction.AI_TOOL_CALLED, 'update_plan', 'ok', steps.length).catch(() => undefined);
    return wrapToolData('update_plan', { recorded: true, steps: steps.length });
  }

  /** A tool the model named that this user was not offered (or that does not exist): never executed, audited. */
  async recordUnknownToolCall(run: AiToolExecutionContext, toolName: string): Promise<void> {
    // A direct SDK call to a custom-prefixed name is still a member's private name: the fixed label, never the name.
    const name = AI_TOOL_NAME_PATTERN.test(toolName) ? (this.customAuditLabelFor(toolName) ?? toolName) : 'invalid_name';
    this.record(run, name, 'denied', null);
    await this.auditCall(run, AuditAction.AI_TOOL_DENIED, name, 'not_offered', null).catch(() => undefined);
  }

  /** Strict parse → fresh access + flag re-check (revoked: stop the turn) → domain read → redactForModel → audit. */
  private async runTool(
    def: AiToolDefinition,
    raw: unknown,
    run: AiToolExecutionContext,
    opts: { meta: boolean; recheck: (flag: PermissionFlagType) => Promise<void>; finish?: (outcome: AiToolCallOutcome, rows: number | null) => void },
  ): Promise<unknown> {
    const parsed = def.input.safeParse(raw);
    if (!parsed.success) {
      opts.finish?.('invalid_input', null);
      return this.invalid(def, run, opts.meta, parsed.error);
    }
    try {
      await opts.recheck(def.permission!);
    } catch (error) {
      this.record(run, def.name, 'denied', null, opts.meta ? 'read' : undefined);
      opts.finish?.('denied', null);
      await this.auditCall(run, AuditAction.AI_TOOL_DENIED, def.name, 'denied', null).catch(() => undefined);
      if (error instanceof AiAccessRevokedError) run.abortTurn('access_revoked');
      throw new Error('tool not permitted');
    }
    try {
      const result = await def.run(run.actor, parsed.data);
      const redacted = redactForModel(result, def);
      if (!redacted.ok) {
        this.record(run, def.name, opts.meta ? 'output_too_large' : 'error', null, opts.meta ? 'read' : undefined);
        opts.finish?.('output_too_large', null);
        await this.auditCall(run, AuditAction.AI_TOOL_CALLED, def.name, 'output_too_large', null).catch(() => undefined);
        return wrapToolData(def.name, { error: 'output_too_large' });
      }
      this.record(run, def.name, 'ok', redacted.rows, opts.meta ? 'read' : undefined);
      opts.finish?.('ok', redacted.rows);
      await this.auditCall(run, AuditAction.AI_TOOL_CALLED, def.name, 'ok', redacted.rows, redacted.truncated ? { truncated: true } : undefined);
      return redacted.payload;
    } catch (error) {
      // Never forward the error text to the model or the log (it could quote record values); a fixed code only.
      const outcome = error instanceof AiToolOutputRefused ? 'output_refused' : 'tool_failed';
      this.logger.warn(`tool ${def.name} failed for turn ${run.turnId}: ${outcome}`);
      this.record(run, def.name, 'error', null, opts.meta ? 'read' : undefined);
      opts.finish?.('error', null);
      await this.auditCall(run, AuditAction.AI_TOOL_CALLED, def.name, outcome === 'tool_failed' ? 'error' : outcome, null).catch(() => undefined);
      return wrapToolData(def.name, { error: 'tool_failed' });
    }
  }

  private async invalid(def: AiToolDefinition, run: AiToolExecutionContext, meta: boolean, error: z.ZodError): Promise<unknown> {
    this.record(run, def.name, 'invalid_input', null, meta ? 'read' : undefined);
    await this.auditCall(run, AuditAction.AI_TOOL_DENIED, def.name, 'invalid_input', null);
    // The Phase 1 direct path keeps its exact answer; the lazy path adds issue codes (never the model's values).
    return wrapToolData(def.name, meta ? { error: 'invalid_input', issues: safeIssues(error, new Set(Object.keys((def.input as z.ZodObject).shape))) } : { error: 'invalid_input' });
  }

  private budgetOf(run: AiToolExecutionContext): AiTurnToolBudget {
    if (run.budget) return run.budget;
    let budget = this.budgets.get(run);
    if (!budget) this.budgets.set(run, (budget = { toolCalls: 0, learnCalls: 0, skillChars: 0 }));
    return budget;
  }

  private record(run: AiToolExecutionContext, name: string, outcome: AiToolCallOutcome, rows: number | null, kind?: 'read' | 'meta' | 'pause'): void {
    const offset = run.emit?.offset();
    // Phase 2 convention: an offset of 0 is omitted (absent = 0), so exact-shape tool_calls readers keep working.
    run.calls.push({ name, outcome, rows, ...(kind ? { kind } : {}), ...(offset ? { offset } : {}) });
  }

  private async auditCall(
    run: AiToolExecutionContext,
    action: typeof AuditAction.AI_TOOL_CALLED | typeof AuditAction.AI_TOOL_DENIED,
    tool: string,
    outcome: AuditOutcome,
    rows: number | null,
    extra?: Record<string, unknown>,
  ): Promise<void> {
    const ctx = aiTenantContext(run.actor);
    await this.tenantContext.runInTenantContext(ctx, (m) =>
      this.audit.record(m, ctx, action, { entityType: 'ai_turn', entityId: run.turnId, metadata: { tool, outcome, rows, conversationId: run.conversationId, ...(extra ?? {}) } }),
    );
  }
}

/** Zod issues as fixed codes, with a path segment only when it is one of the schema's own keys (never a model value). */
export function safeIssues(error: z.ZodError, knownKeys: ReadonlySet<string>): string[] {
  const out = new Set<string>();
  for (const issue of error.issues) {
    const head = issue.path[0];
    out.add(typeof head === 'string' && knownKeys.has(head) ? `${head}: ${issue.code}` : issue.code);
    if (out.size >= 5) break;
  }
  return [...out];
}

/**
 * Apps / logic functions: a custom tool call's `args` (the only part of the call any parser walks deeply) within
 * AI_CUSTOM_TOOL_MAX_ARGS_DEPTH levels and a size that can still fit AI_EXECUTE_MAX_ARGS_BYTES of JSON. Iterative (an
 * explicit stack, never recursion) and stops at the first excess, so its own cost is bounded by that byte budget. The
 * size counted is a LOWER bound of the JSON bytes (one per value, plus every string's and key's length), so the exact
 * byte check in EXECUTE_TOOL_INPUT still decides every call this lets through. A missing or non-object `args` passes
 * here and is refused (or defaulted) by the strict outer parse.
 */
export function withinCustomArgsBounds(raw: unknown): boolean {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return true;
  const args = (raw as Record<string, unknown>).args;
  if (args === null || typeof args !== 'object') return true;
  const stack: Array<[unknown, number]> = [[args, 1]];
  let size = 0;
  while (stack.length) {
    const [value, depth] = stack.pop()!;
    size += 1;
    if (typeof value === 'string') size += value.length;
    if (size > AI_EXECUTE_MAX_ARGS_BYTES) return false;
    if (value === null || typeof value !== 'object') continue;
    if (depth > AI_CUSTOM_TOOL_MAX_ARGS_DEPTH) return false;
    if (Array.isArray(value)) {
      if (size + stack.length + value.length > AI_EXECUTE_MAX_ARGS_BYTES) return false;
      for (let i = 0; i < value.length; i++) stack.push([value[i], depth + 1]);
    } else {
      const keys = Object.keys(value);
      if (size + stack.length + keys.length > AI_EXECUTE_MAX_ARGS_BYTES) return false;
      for (const key of keys) {
        size += key.length;
        if (size > AI_EXECUTE_MAX_ARGS_BYTES) return false;
        stack.push([(value as Record<string, unknown>)[key], depth + 1]);
      }
    }
    if (size + stack.length > AI_EXECUTE_MAX_ARGS_BYTES) return false;
  }
  return true;
}

type JsonSchemaInput = Parameters<typeof jsonSchema>[0];

/** The fixed SDK tool names (a custom tool may never take one). */
const META_TOOL_NAMES: ReadonlySet<string> = new Set(['ask_question', 'execute_tool', 'learn_tools', 'load_skills', 'propose_action', 'request_form', 'update_plan']);

/** One custom tool as THIS turn bound it: the source's descriptor, its checked audit identity and its learn_tools entry. */
interface BoundCustomTool {
  tool: AiCustomToolDescriptor;
  audit: AiCustomToolAudit;
  learned: AiLearnedTool;
}

/** One custom tool's `learn_tools` entry (owner-written summary, the saved schema, the source's output fields, no record data). */
function learnedCustomToolOf(tool: AiCustomToolDescriptor, outputFields: readonly string[]): AiLearnedTool {
  return deepFreeze({ name: tool.name, description: tool.summary, inputSchema: publishedInputSchema(tool.input), outputFields: [...outputFields], limits: {} } satisfies AiLearnedTool);
}

/**
 * A safe id in a custom tool's audit identity: letters, digits and '-' only (no space, '_' or punctuation), so a
 * multi-word name, a `fn_` name or a sentence of owner text cannot pass. Shape only: the source must emit ids (the
 * logic-function provider emits the function's UUID).
 */
const SAFE_AUDIT_ID = /^[A-Za-z0-9-]{1,64}$/;
/** Metadata keys the registry itself writes on a tool audit row; a source's `extra` may never set them. */
const RESERVED_AUDIT_KEYS: ReadonlySet<string> = new Set(['tool', 'outcome', 'rows', 'conversationId', 'learned', 'unknown', 'truncated']);

/**
 * The source's audit identity for one tool, or null (the tool is not offered) when it throws or is not of the safe shape:
 * `learned` = `<auditLabel>:<safe id>`, `extra` = at most 3 keys, each a tool-like word, each value a safe id.
 */
function safeCustomAudit(source: AiCustomToolSource, tool: AiCustomToolDescriptor, auditLabel: string): AiCustomToolAudit | null {
  let audit: AiCustomToolAudit;
  try {
    audit = source.auditOf(tool);
  } catch {
    return null;
  }
  const learned = audit?.learned;
  if (typeof learned !== 'string' || !learned.startsWith(`${auditLabel}:`) || !SAFE_AUDIT_ID.test(learned.slice(auditLabel.length + 1))) return null;
  const extra = audit.extra;
  if (!extra || typeof extra !== 'object' || Array.isArray(extra)) return null;
  const entries = Object.entries(extra);
  if (entries.length > 3 || entries.some(([k, v]) => !/^[a-z][A-Za-z0-9]{0,31}$/.test(k) || RESERVED_AUDIT_KEYS.has(k) || typeof v !== 'string' || !SAFE_AUDIT_ID.test(v))) return null;
  return Object.freeze({ learned, extra: Object.freeze(Object.fromEntries(entries)) });
}

/**
 * Every object key of a custom tool's result (depth ≤ 5): the output allowlist of a function whose shape the owner wrote.
 * The DENYLIST of `redactForModel` still refuses the whole result on a sensitive key, and values are still masked.
 */
export function objectKeysOf(value: unknown, out = new Set<string>(), depth = 0): Set<string> {
  if (depth > 5 || !value || typeof value !== 'object') return out;
  if (Array.isArray(value)) {
    for (const item of value) objectKeysOf(item, out, depth + 1);
    return out;
  }
  for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
    out.add(key);
    objectKeysOf(inner, out, depth + 1);
  }
  return out;
}
