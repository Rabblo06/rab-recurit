/**
 * Settings → Apps → Custom → Logic functions: the CONTRACT between the four lanes (be-core, be-runner, be-exec, apps-fn).
 * Types and constants only: no behaviour, no Nest providers, no I/O. A change after publication is announced to every lane
 * with the diff (plan-docs/apps-fn-BACKEND-SPLIT.md, "Contracts").
 *
 * Owner: be-core — the record itself (`logic-function.module.ts`, `contract/`, `entities/`, `dto/`, `controllers/`,
 * `services/`, `constants/`, `exceptions/`), `logic-function-permission/policies/` and
 * `logic-function-trigger/services/logic-function-trigger-settings.ts`. be-runner owns `runner/`; be-exec owns the run side
 * (`logic-function-executor/`, `logic-function-execution-throttle/`, `logic-function-permission/` except `policies/`,
 * `logic-function-drivers/`, `logic-function-tool-provider/`, `logic-function-trigger/constants/`).
 *
 * Transport: REST under `rest/v1`, like every other Crewflow module (no GraphQL). Web console only (`@ManagerApplication`).
 * Every route sits behind `JwtAuthGuard` + `LogicFunctionAccessGuard` (layer 1) and the service repeats the same checks
 * (layer 2). Identity and organisation come from the verified session (`AuthContext`), never from a body or a query.
 * A body field the DTO does not declare (`organisationId`, `ownerUserId`, `version`, `id`, `status`, ...) is a 400
 * (`forbidNonWhitelisted`).
 *
 * OWNER DECISION 2026-12-25 12:50 (docs/OWNER-QUEUE.md): a logic function is PRIVATE to its owner; create / edit / test /
 * run use the existing Workspace AI access (`ai.use`, a workspace, CEO or current Initial Manager eligibility, the platform
 * and organisation AI switches); every run re-checks the permission behind the one Crewflow lookup it uses (be-exec); no
 * new permission flag. When the owner is removed or loses that access their functions stop running and leave the AI tools
 * immediately (the read port re-checks `core.ai_actor_eligible()` in SQL); the records are KEPT for audit and never
 * deleted automatically. The read / write / run access policies are separate classes (policies/), as Twenty's resolver
 * separates its policies; today all three apply the same gates. Every refusal is the SAME uniform
 * `404 LOGIC_FUNCTION_NOT_AVAILABLE` (the AI module's rule: which gate refused is never disclosed). Another member's
 * function, another workspace's function, a deleted function and a malformed id are all `404 LOGIC_FUNCTION_NOT_FOUND`.
 *
 * Triggers: only the AI tool trigger exists (`isTool`). HTTP, Cron, Database event and Workflow action are "Coming soon":
 * a request carrying `triggers` (any value) is a 400 `TRIGGER_COMING_SOON` and nothing about them is stored.
 * The AI tool's input schema (`toolInputSchema`) is DERIVED by the server from the parsed program (the runner's
 * `program.parameters`) on every save; the client never sends it.
 *
 *  ┌────────┬──────────────────────────────────────────────┬──────────────────────────────────────┬───────────────────────┐
 *  │ Method │ Path                                         │ Body                                 │ Answer                │
 *  ├────────┼──────────────────────────────────────────────┼──────────────────────────────────────┼───────────────────────┤
 *  │ GET    │ /rest/v1/logic-functions                     │ —   (query: ?search=, ≤ 80 chars)    │ LogicFunctionListView │
 *  │ GET    │ /rest/v1/logic-functions/:id                 │ —                                    │ LogicFunctionView     │
 *  │ POST   │ /rest/v1/logic-functions                     │ LogicFunctionCreateRequest           │ 201 LogicFunctionView │
 *  │ PATCH  │ /rest/v1/logic-functions/:id                 │ LogicFunctionUpdateRequest           │ LogicFunctionView     │
 *  │ DELETE │ /rest/v1/logic-functions/:id                 │ LogicFunctionDeleteRequest           │ 200 { deleted: true } │
 *  │ GET    │ /rest/v1/apps                                │ —                                    │ AppsOverviewView      │
 *  │ GET    │ /rest/v1/apps/standard                       │ —                                    │ AppsStandardView      │
 *  │ GET    │ /rest/v1/apps/custom                         │ —                                    │ AppsCustomView        │
 *  └────────┴──────────────────────────────────────────────┴──────────────────────────────────────┴───────────────────────┘
 *  be-exec owns (not here): POST /rest/v1/logic-functions/test (an unsaved draft) and POST /rest/v1/logic-functions/:id/test.
 *  The AI tool registry reads saved functions through `LogicFunctionRepositoryPort` (below), fresh from PostgreSQL on every
 *  turn and every invocation: there is no catalogue cache to invalidate after save, rename, disable or delete.
 *
 * Errors (`{ code, message, problems? }`, fixed server text, never echoing input):
 *   400 LOGIC_FUNCTION_INVALID           problems: LogicFunctionProblem[] (field + code + message)
 *   400 LOGIC_FUNCTION_TIMEOUT_INVALID   the timeout is not an integer 1..900 (also listed in problems)
 *   404 LOGIC_FUNCTION_NOT_FOUND         not yours / not in this workspace / deleted / malformed id
 *   404 LOGIC_FUNCTION_NOT_AVAILABLE     an AI gate refused (uniform)
 *   409 LOGIC_FUNCTION_NAME_TAKEN        you already have a live function with this name (case-insensitive)
 *   409 LOGIC_FUNCTION_VERSION_CONFLICT  `expectedVersion` is not the stored version (someone saved in between)
 *   409 LOGIC_FUNCTION_LIMIT_REACHED     at most LOGIC_FUNCTION_LIMITS.maxPerOwner live functions per owner
 *   409 LOGIC_FUNCTION_TOOL_LIMIT        at most LOGIC_FUNCTION_LIMITS.maxToolsPerOwner of them with AI tool on (create or update)
 */
import type { EntityManager } from 'typeorm';

// ── Limits (the migration CHECKs, the DTOs and the service use these exact numbers) ────────────────────────────────────

export const LOGIC_FUNCTION_LIMITS = Object.freeze({
  /** Slug, like AI skills: lower-case letter first, then letters, digits and '-'. 2..48 characters. */
  nameMaxChars: 48,
  descriptionMaxChars: 300,
  /** UTF-8 bytes of `source`: the runner's hard limit (HARD_LIMITS.maxSourceBytes); saves parse with this limit. */
  sourceMaxBytes: 16_000,
  timeoutMinSeconds: 1,
  timeoutMaxSeconds: 900,
  timeoutDefaultSeconds: 300,
  /** Serialised JSON bytes (UTF-8) of `guided` and of `toolInputSchema`, each. */
  jsonMaxBytes: 8_192,
  /** An AI tool takes at most this many input parameters (derived from the program; checked when `isTool`). */
  toolParametersMax: 10,
  toolParameterNameMaxChars: 40,
  guidedNameFilterMaxChars: 80,
  guidedResultLimitMax: 25,
  /** Live (not deleted) functions per owner per workspace. */
  maxPerOwner: 50,
  /**
   * Of those, live functions with AI tool on (`isTool`) at once: one chat turn offers at most AI_MAX_CUSTOM_TOOLS_PER_TURN
   * (20) custom tools, so a 21st would be saved but silently never offered. Enabling one more is a 409 instead (a spec
   * pins the two numbers together).
   */
  maxToolsPerOwner: 20,
  searchMaxChars: 80,
});

export const LOGIC_FUNCTION_NAME_PATTERN = /^[a-z][a-z0-9-]{1,47}$/;
/** AI tool parameter names (keys of the tool's JSON input), checked on the DERIVED parameters when `isTool` is on. */
export const LOGIC_FUNCTION_TOOL_PARAMETER_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;

/** Trigger kinds shown greyed out as "Coming soon": none can be switched on and nothing about them is stored. */
export const LOGIC_FUNCTION_COMING_SOON_TRIGGERS = ['http', 'cron', 'database', 'workflow'] as const;
export type LogicFunctionComingSoonTrigger = (typeof LOGIC_FUNCTION_COMING_SOON_TRIGGERS)[number];

/**
 * The AI tool name be-exec registers for a saved function: `fn_` + the name with '-' → '_'. Always matches the registry's
 * AI_TOOL_NAME_PATTERN (/^[a-z][a-z0-9_]{2,63}$/) because the name pattern above is a subset of it after the mapping.
 */
export function logicFunctionToolName(name: string): string {
  return `fn_${name.replace(/-/g, '_')}`;
}

// ── Stored shapes ─────────────────────────────────────────────────────────────────────────────────────────────────────

export const LOGIC_FUNCTION_MODES = ['code', 'guided'] as const;
export type LogicFunctionMode = (typeof LOGIC_FUNCTION_MODES)[number];

/** The runner's ParameterType (runner/ast.ts), which is also a JSON Schema type name. */
export const LOGIC_FUNCTION_TOOL_PARAMETER_TYPES = ['string', 'number', 'boolean', 'object', 'array'] as const;
export type LogicFunctionToolParameterType = (typeof LOGIC_FUNCTION_TOOL_PARAMETER_TYPES)[number];

export const LOGIC_FUNCTION_GUIDED_DATE_FILTERS = ['today', 'tomorrow'] as const;
export type LogicFunctionGuidedDateFilter = (typeof LOGIC_FUNCTION_GUIDED_DATE_FILTERS)[number];

/**
 * Guided mode (non-developers): ONE permitted read lookup. `lookup` names a read tool of the AI tool registry; be-core only
 * checks its SHAPE (identifier). Whether the actor may use it is decided by be-exec at every test and invocation (the
 * registry's own permission flag, re-read from PostgreSQL), never by the saved value.
 */
export interface LogicFunctionGuidedSpec {
  lookup: string;
  dateFilter: LogicFunctionGuidedDateFilter | null;
  nameFilter: string | null;
  /** 1..LOGIC_FUNCTION_LIMITS.guidedResultLimitMax */
  limit: number;
}

/**
 * The AI tool's input, as JSON Schema (the shape Twenty's tool trigger settings and the model providers use). DERIVED by
 * the server from the parsed program's declared parameters (`main = async (params: { hours: number; note?: string })`):
 * `properties` in declaration order, `required` = the non-optional ones. Guided mode has no parameters (empty schema).
 * Stored for every function (so the editor shows it), used only while `isTool` is on; be-exec re-parses the source on
 * every invocation and never trusts the stored schema for validation.
 */
export interface LogicFunctionToolInputSchema {
  type: 'object';
  properties: Record<string, { type: LogicFunctionToolParameterType; description: string }>;
  required: string[];
  additionalProperties: false;
}

export const EMPTY_LOGIC_FUNCTION_TOOL_INPUT_SCHEMA: Readonly<LogicFunctionToolInputSchema> = Object.freeze({
  type: 'object' as const,
  properties: Object.freeze({}) as Record<string, never>,
  required: Object.freeze([]) as unknown as string[],
  additionalProperties: false as const,
});

/** One row of `core.logic_function` as the services see it (camelCase). Timestamps are ISO-8601 strings. */
export interface LogicFunctionRecord {
  id: string;
  organisationId: string;
  workspaceId: string;
  ownerUserId: string;
  /** 1 on create; +1 on every successful update (and on delete). */
  version: number;
  name: string;
  description: string;
  /** Integer 1..900, default 300. */
  timeoutSeconds: number;
  mode: LogicFunctionMode;
  /** The expression-language program (index.ts in the editor). '' allowed only in guided mode. */
  source: string;
  /** Required in guided mode, null in code mode. */
  guided: LogicFunctionGuidedSpec | null;
  /** The AI tool trigger (Twenty: `isTool`): exposes the function to its OWNER's AI chat. The only live trigger. */
  isTool: boolean;
  /** Derived on save from the program (see LogicFunctionToolInputSchema). */
  toolInputSchema: LogicFunctionToolInputSchema;
  createdAt: string;
  updatedAt: string;
  /** Never set on a record a caller can see (deleted functions are invisible). */
  deletedAt: string | null;
}

// ── Requests (the DTOs validate exactly these; any other key is a 400) ────────────────────────────────────────────────

export interface LogicFunctionCreateRequest {
  name: string;
  description?: string;
  timeoutSeconds?: number;
  mode: LogicFunctionMode;
  source?: string;
  guided?: LogicFunctionGuidedSpec | null;
  /** Default false. */
  isTool?: boolean;
  /** "Coming soon": present at all (any value) → 400 TRIGGER_COMING_SOON. Declared only so the answer is specific. */
  triggers?: unknown;
}

/** A partial update. `expectedVersion` is required: a stale save is a 409, never a silent overwrite. */
export interface LogicFunctionUpdateRequest {
  expectedVersion: number;
  name?: string;
  description?: string;
  timeoutSeconds?: number;
  mode?: LogicFunctionMode;
  source?: string;
  guided?: LogicFunctionGuidedSpec | null;
  isTool?: boolean;
  /** "Coming soon": present at all → 400 TRIGGER_COMING_SOON. */
  triggers?: unknown;
}

/** Confirmed delete: the client must send `confirm: true` and the version it showed the user. */
export interface LogicFunctionDeleteRequest {
  confirm: true;
  expectedVersion: number;
}

// ── Views (what the API answers) ──────────────────────────────────────────────────────────────────────────────────────

/** The full record minus tenancy columns (organisation / workspace / owner are always the caller's own). */
export type LogicFunctionView = Omit<LogicFunctionRecord, 'organisationId' | 'workspaceId' | 'ownerUserId' | 'deletedAt'>;

/** One row of the Logic functions table: Name, Description, Trigger, Timeout. No source. */
export interface LogicFunctionSummaryView {
  id: string;
  name: string;
  description: string;
  timeoutSeconds: number;
  version: number;
  /** The AI tool trigger is on (the table's Trigger column). */
  isTool: boolean;
  updatedAt: string;
}

export interface LogicFunctionListView {
  /** The caller's own live functions only. `total` counts exactly these, never anyone else's. */
  total: number;
  items: LogicFunctionSummaryView[];
}

export interface LogicFunctionProblem {
  field: string;
  code: string;
  message: string;
  /** 1-based position in `source`, for a parse problem the runner located. */
  line?: number;
  column?: number;
}

// ── Apps inventory ────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Standard resource keys. `available: false` means Crewflow has no such resource at all (count 0, no items) — the
 * inventory never invents a count. Today: views, view fields, page layouts and page layout tabs do not exist as records.
 */
export type AppsStandardResourceKey =
  | 'views'
  | 'viewFields'
  | 'pageLayouts'
  | 'pageLayoutTabs'
  | 'navigationItems'
  | 'aiSkills'
  | 'aiTools'
  | 'permissionFlags';

export interface AppsInventoryItem {
  /** Stable key within its resource (a skill name, a tool name, a flag key, a navigation item id, ...). */
  key: string;
  label: string;
  description: string | null;
  /** Client route to open, or null for a read-only row (no pointer, no chevron, no keyboard activation). */
  href: string | null;
  /**
   * Permission flags only (H80 item 5, the Access column): whether the CALLER holds this flag right now, from the same
   * effective-permission set the request is authorised from. A display hint, never authority: every route still checks.
   */
  allowed?: boolean;
}

export interface AppsStandardResource {
  key: AppsStandardResourceKey;
  section: 'interface' | 'automationAndAi' | 'access';
  available: boolean;
  /** Visible to THIS caller under their current role and the existing visibility rules. */
  count: number;
  items: AppsInventoryItem[];
  /** Set when the caller may not see this resource (count 0, no items); fixed text. */
  unavailableReason?: 'not_in_crewflow' | 'not_permitted';
}

export interface AppsStandardView {
  resources: AppsStandardResource[];
}

export interface AppsCustomRoleItem extends AppsInventoryItem {
  assignedUserCount: number;
}

export interface AppsCustomView {
  /** The caller's OWN live functions only (private per owner); `available: false` when the AI gates refuse. */
  logicFunctions: { available: boolean; count: number; items: LogicFunctionSummaryView[] };
  /** Custom (non-system, non-agent) roles of the caller's workspace; needs `role.view`. Default roles are separate. */
  roles: { available: boolean; count: number; items: AppsCustomRoleItem[] };
  /** System roles, listed separately so they are never counted as custom. */
  defaultRoles: { available: boolean; count: number };
}

export interface AppsOverviewView {
  standard: { count: number };
  custom: { count: number };
}

// ── Port for be-exec (the read side of saved functions) ──────────────────────────────────────────────────────────────

/** Who is asking. Must equal the tenant context bound on `manager` (the implementation re-checks and fails closed). */
export interface LogicFunctionActor {
  organisationId: string;
  workspaceId: string;
  userId: string;
}

/**
 * Implemented by be-core (`LogicFunctionRepository`, exported by `LogicFunctionModule` under LOGIC_FUNCTION_REPOSITORY).
 * Every method runs on a manager the CALLER already bound with `TenantContextService.runInTenantContext` for `actor`
 * (RLS FORCE then binds organisation + workspace + owner), and its query ALSO names organisation, workspace and owner
 * (layer 3). Nothing here checks the AI gates or permissions: be-exec re-checks those at every test and invocation.
 */
export interface LogicFunctionRepositoryPort {
  /**
   * The actor's own live function, or null (→ the caller answers 404). Malformed ids answer null, never throw. Also null
   * when the actor is no longer AI-eligible (`core.ai_actor_eligible()` in the query): a removed owner's functions stop
   * running at once.
   */
  findOwned(manager: EntityManager, actor: LogicFunctionActor, id: string): Promise<LogicFunctionRecord | null>;
  /**
   * The actor's own live functions with `isTool = true`, ordered by name, at most LOGIC_FUNCTION_LIMITS.maxPerOwner; empty
   * when the actor is no longer AI-eligible (the functions leave the AI tools at once).
   */
  listAiTools(manager: EntityManager, actor: LogicFunctionActor): Promise<LogicFunctionRecord[]>;
}

export const LOGIC_FUNCTION_REPOSITORY = Symbol('LOGIC_FUNCTION_REPOSITORY');

// ── Audit (actions be-core writes; be-exec writes tested / executed) ────────────────────────────────────────────────────

/**
 * `audit_log.action` values (engine/core-modules/audit/audit.service.ts AuditAction.LOGIC_FUNCTION_*). Metadata holds ONLY
 * { functionId, workspaceId, version, outcome } (+ be-exec: { trigger: 'test' | 'ai_tool', durationMs, errorCode? }).
 * Never the source, the name, the description, inputs, outputs or model content. entityType 'logic_function'.
 */
export const LOGIC_FUNCTION_AUDIT_ACTIONS = Object.freeze({
  created: 'logic_function.created',
  updated: 'logic_function.updated',
  deleted: 'logic_function.deleted',
  tested: 'logic_function.tested',
  executed: 'logic_function.executed',
} as const);

export const LOGIC_FUNCTION_AUDIT_ENTITY_TYPE = 'logic_function';
