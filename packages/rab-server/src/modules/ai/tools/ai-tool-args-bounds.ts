import { AI_EXECUTE_MAX_ARGS_BYTES } from './ai-tool.constants';

/**
 * BUG-026: the deepest nesting of an `execute_tool` call's `args` (the args object itself is level 1), checked iteratively
 * BEFORE any parser or `JSON.stringify` sees them, so a hostile, extremely nested value can never reach a recursive walk
 * (a RangeError surfacing as an SDK error instead of the audited `invalid_input`). Every built-in read tool's input is at
 * most 2 levels deep (args → an enum array); a spec pins every published schema well under this bound. The same value
 * and counting as the Apps custom-tool bound (AI_CUSTOM_TOOL_MAX_ARGS_DEPTH, #494).
 */
export const AI_EXECUTE_MAX_ARGS_DEPTH = 8;

/**
 * True when a model's `execute_tool` call has `args` within AI_EXECUTE_MAX_ARGS_DEPTH levels and a size that can still fit
 * AI_EXECUTE_MAX_ARGS_BYTES of JSON. Iterative (an explicit stack, never recursion) and stops at the first excess, so its
 * own cost is bounded by that byte budget. The size counted is a LOWER bound of the JSON bytes (one per value, plus every
 * string's and key's length), so the exact byte check in EXECUTE_TOOL_INPUT still decides every call this lets through.
 * A missing or non-object `args` passes here and is refused (or defaulted) by the strict outer parse.
 */
export function withinExecuteArgsBounds(raw: unknown, maxDepth: number = AI_EXECUTE_MAX_ARGS_DEPTH, maxBytes: number = AI_EXECUTE_MAX_ARGS_BYTES): boolean {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return true;
  const args = (raw as Record<string, unknown>).args;
  if (args === null || typeof args !== 'object') return true;
  const stack: Array<[unknown, number]> = [[args, 1]];
  let size = 0;
  while (stack.length) {
    const [value, depth] = stack.pop()!;
    size += 1;
    if (typeof value === 'string') size += value.length;
    if (size > maxBytes) return false;
    if (value === null || typeof value !== 'object') continue;
    if (depth > maxDepth) return false;
    if (Array.isArray(value)) {
      if (size + stack.length + value.length > maxBytes) return false;
      for (let i = 0; i < value.length; i++) stack.push([value[i], depth + 1]);
    } else {
      const keys = Object.keys(value);
      if (size + stack.length + keys.length > maxBytes) return false;
      for (const key of keys) {
        size += key.length;
        if (size > maxBytes) return false;
        stack.push([(value as Record<string, unknown>)[key], depth + 1]);
      }
    }
    if (size + stack.length > maxBytes) return false;
  }
  return true;
}
