/**
 * Which triggers can start a run (owner decision 2026-12-25 12:50; the role of Twenty's logic-function-trigger, for
 * structure only). ONLY the AI tool trigger is live: a saved function with `aiTool.enabled` is offered to its owner in
 * chat (LogicFunctionToolProvider). HTTP, Cron, Database event and Workflow action are "Coming soon": this module has
 * no run path for them at all — no route, schedule, listener or queue processor reads those settings
 * (`__tests__/static/logic-function-execution-inert-triggers.spec.ts`). The Test tab is a manual run, not a trigger.
 */
export const LOGIC_FUNCTION_TRIGGER_AVAILABILITY = Object.freeze({
  aiTool: 'live',
  http: 'coming_soon',
  cron: 'coming_soon',
  database: 'coming_soon',
  workflow: 'coming_soon',
} as const);

export type LogicFunctionTriggerKind = keyof typeof LOGIC_FUNCTION_TRIGGER_AVAILABILITY;
