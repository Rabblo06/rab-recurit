/** Stable error codes (contract: "Errors"). */
export const LogicFunctionErrorCode = Object.freeze({
  INVALID: 'LOGIC_FUNCTION_INVALID',
  TIMEOUT_INVALID: 'LOGIC_FUNCTION_TIMEOUT_INVALID',
  NOT_FOUND: 'LOGIC_FUNCTION_NOT_FOUND',
  NOT_AVAILABLE: 'LOGIC_FUNCTION_NOT_AVAILABLE',
  NAME_TAKEN: 'LOGIC_FUNCTION_NAME_TAKEN',
  VERSION_CONFLICT: 'LOGIC_FUNCTION_VERSION_CONFLICT',
  LIMIT_REACHED: 'LOGIC_FUNCTION_LIMIT_REACHED',
  TOOL_LIMIT: 'LOGIC_FUNCTION_TOOL_LIMIT',
} as const);

/** The partial unique index of LogicFunctionSchema1786724600000 (one live name per owner, organisation and workspace). */
export const LOGIC_FUNCTION_NAME_UNIQUE_INDEX = 'logic_function_owner_name_key';

/** Write throttle of the CRUD routes (per caller), the same budget as the AI skills settings writes. */
export const LOGIC_FUNCTION_WRITE_THROTTLE = { default: { limit: 20, ttl: 60_000 } } as const;

/** Client routes the Apps inventory links to (rab-front router; the hash in the demo is the demo's router only). */
export const APPS_ROUTES = Object.freeze({
  logicFunction: (id: string) => `/settings/apps/custom/functions/${id}`,
  aiSkills: '/settings/ai?tab=skills',
  aiTools: '/settings/ai?tab=tools',
  roles: '/settings/workspace/roles',
  role: (id: string) => `/settings/workspace/members/roles/${id}`,
});
