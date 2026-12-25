import { LOGIC_FUNCTION_LIMITS } from '../constants/appsConstants';
import { STARTER } from '../constants/logicFunctionEditorConstants';
import type { LogicFunctionAiParameter, LogicFunctionDraft, LogicFunctionEditorTab, LogicFunctionTriggers, LogicFunctionView } from '../types/appsTypes';

/** The only manual-trigger state the client holds or sends: all off (they are "Coming soon"). */
export const defaultTriggers = (): LogicFunctionTriggers => ({
  http: { enabled: false, method: 'POST', path: '/my-function', requireAuth: true },
  cron: { enabled: false, expression: '0 9 * * *' },
  database: { enabled: false, object: 'Shifts', event: 'updated' },
  workflow: { enabled: false },
});

/** A unique starting name among the caller's own functions: new-tool, new-tool-2, ... */
export function nextName(taken: readonly string[]): string {
  const names = new Set(taken.map((n) => n.toLowerCase()));
  let name = 'new-tool';
  let suffix = 1;
  while (names.has(name)) name = `new-tool-${++suffix}`;
  return name;
}

/**
 * The AI tool's input fields, read from `main`'s parameter type for display and for the saved tool schema. The server
 * parses the same source with the runner and refuses anything this sketch accepts but the language does not.
 */
export function declaredParameters(source: string): LogicFunctionAiParameter[] {
  const m = /main\s*=\s*(?:async\s*)?\(\s*[A-Za-z_$][\w$]*\s*:\s*\{([^}]*)\}/.exec(source) ?? /function\s+main\s*\(\s*[A-Za-z_$][\w$]*\s*:\s*\{([^}]*)\}/.exec(source);
  if (!m) return [];
  const out: LogicFunctionAiParameter[] = [];
  for (const field of m[1]!.split(/[;,\n]/)) {
    const f = /^\s*["']?([A-Za-z_][A-Za-z0-9_]*)["']?\s*(\?)?\s*:\s*(string|number|boolean)\s*$/.exec(field);
    if (f && out.length < 10) out.push({ name: f[1]!, type: f[3] as 'string' | 'number' | 'boolean', required: !f[2], description: `Input for ${f[1]}.` });
  }
  return out;
}

export function sampleValue(p: LogicFunctionAiParameter): unknown {
  return { number: 2, integer: 2, boolean: true, date: 'today', string: 'Alex' }[p.type] ?? 'Alex';
}

export function emptyDraft(name: string, guided: boolean, lookup: string | null): LogicFunctionDraft {
  return {
    name,
    description: '',
    timeoutSeconds: LOGIC_FUNCTION_LIMITS.timeoutDefaultSeconds,
    mode: guided ? 'guided' : 'code',
    source: STARTER,
    guided: { lookup: lookup ?? '', dateFilter: 'today', nameFilter: null, limit: LOGIC_FUNCTION_LIMITS.guidedResultLimitMax },
    triggers: defaultTriggers(),
    aiTool: { enabled: true, parameters: [] },
  };
}

export function fromView(v: LogicFunctionView, lookup: string | null): LogicFunctionDraft {
  return {
    name: v.name,
    description: v.description,
    timeoutSeconds: v.timeoutSeconds,
    mode: v.mode,
    source: v.source || STARTER,
    guided: v.guided ?? { lookup: lookup ?? '', dateFilter: 'today', nameFilter: null, limit: LOGIC_FUNCTION_LIMITS.guidedResultLimitMax },
    // A manual trigger saved before "Coming soon" is shown off and saved off: none of them ever runs.
    triggers: defaultTriggers(),
    aiTool: v.aiTool,
  };
}

/** Which tab a server problem belongs to. */
export function tabOf(field: string): LogicFunctionEditorTab {
  if (/^(name|description|timeoutSeconds)/.test(field)) return 'settings';
  if (/^triggers|^aiTool/.test(field)) return 'triggers';
  return 'editor';
}
