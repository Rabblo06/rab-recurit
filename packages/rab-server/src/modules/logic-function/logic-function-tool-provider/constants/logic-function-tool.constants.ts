/**
 * Apps / logic functions: how a saved function appears as an AI tool (A5 / H59, owner 2026-12-26). These moved here from
 * modules/ai/tools/ai-tool.constants.ts; the AI tool registry reads them only through `LogicFunctionToolProvider.naming`
 * and checks them once at registration (the prefix may start no built-in or SDK tool name).
 */

/** The name prefix of every logic-function tool: `fn_` + the saved name (contract `logicFunctionToolName`). */
export const LOGIC_FUNCTION_TOOL_PREFIX = 'fn_';

/** The fixed tool label of a logic-function tool in audit rows (`ai.tool_called` / `ai.tool_denied` / `learn_tools`): the function's own name is private. */
export const LOGIC_FUNCTION_TOOL_AUDIT_LABEL = 'custom_function';

/** The one key a function's result is wrapped under before the registry's output guard (its own keys are the function's). */
export const LOGIC_FUNCTION_TOOL_RESULT_KEY = 'result';
