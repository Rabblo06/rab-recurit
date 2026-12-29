import { LOGIC_FUNCTION_TRIGGER_AVAILABILITY } from '../constants/trigger-availability';

/**
 * Saving trigger settings (owner decision 2026-12-25 12:50). The AI tool trigger is the only live trigger, and it is saved
 * as the record's own `isTool` flag. HTTP, Cron, Database event and Workflow action are "Coming soon"
 * (LOGIC_FUNCTION_TRIGGER_AVAILABILITY): a request that carries `triggers` at all — any value, even all switched off,
 * null or {} — is refused with 400 TRIGGER_COMING_SOON, and nothing about them is stored. The record's validation
 * (services/logic-function-validation.ts) calls this on every create and update, for every caller (layer 2).
 */
export interface LogicFunctionTriggerSettingsProblem {
  field: 'triggers';
  code: 'TRIGGER_COMING_SOON';
  message: string;
}

export const LOGIC_FUNCTION_TRIGGER_COMING_SOON_MESSAGE =
  'HTTP, Cron, Database event and Workflow action triggers are coming soon. Only the AI tool trigger can be used.';

/** The trigger kinds that are not live yet, from the one availability table. */
export const LOGIC_FUNCTION_COMING_SOON_TRIGGER_KINDS = Object.freeze(
  (Object.keys(LOGIC_FUNCTION_TRIGGER_AVAILABILITY) as Array<keyof typeof LOGIC_FUNCTION_TRIGGER_AVAILABILITY>).filter(
    (k) => LOGIC_FUNCTION_TRIGGER_AVAILABILITY[k] === 'coming_soon',
  ),
);

/** `undefined` (the key is absent) is the only accepted value; anything else is the Coming-soon problem. */
export function triggerSettingsProblem(value: unknown): LogicFunctionTriggerSettingsProblem | null {
  if (value === undefined) return null;
  return { field: 'triggers', code: 'TRIGGER_COMING_SOON', message: LOGIC_FUNCTION_TRIGGER_COMING_SOON_MESSAGE };
}
