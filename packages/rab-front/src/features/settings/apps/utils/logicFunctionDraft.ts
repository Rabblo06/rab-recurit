import { LOGIC_FUNCTION_LIMITS } from '../constants/appsConstants';
import { STARTER } from '../constants/logicFunctionEditorConstants';
import type { LogicFunctionAiParameter, LogicFunctionDraft, LogicFunctionEditorTab, LogicFunctionToolInputSchema, LogicFunctionView } from '../types/appsTypes';

/** A unique starting name among the caller's own functions: new-tool, new-tool-2, ... */
export function nextName(taken: readonly string[]): string {
  const names = new Set(taken.map((n) => n.toLowerCase()));
  let name = 'new-tool';
  let suffix = 1;
  while (names.has(name)) name = `new-tool-${++suffix}`;
  return name;
}

/**
 * A PREVIEW of the AI tool's input fields, read from `main`'s parameter type while the source is being edited. Never sent:
 * the server derives the stored `toolInputSchema` from the runner's parse on save (owner decision 2026-12-25).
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
  return { number: 2, boolean: true, object: {}, array: [], string: 'Alex' }[p.type] ?? 'Alex';
}

export function emptyDraft(name: string, guided: boolean, lookup: string | null): LogicFunctionDraft {
  return {
    name,
    description: '',
    timeoutSeconds: LOGIC_FUNCTION_LIMITS.timeoutDefaultSeconds,
    mode: guided ? 'guided' : 'code',
    source: STARTER,
    guided: { lookup: lookup ?? '', dateFilter: 'today', nameFilter: null, limit: LOGIC_FUNCTION_LIMITS.guidedResultLimitMax },
    isTool: true,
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
    isTool: v.isTool,
  };
}

/** The saved, server-derived AI tool parameters, in declaration order. */
export function schemaParameters(schema: LogicFunctionToolInputSchema | null | undefined): LogicFunctionAiParameter[] {
  if (!schema?.properties) return [];
  const required = new Set(schema.required ?? []);
  return Object.entries(schema.properties).map(([name, p]) => ({ name, type: p.type, required: required.has(name), description: p.description }));
}

/** Which tab a server problem belongs to. */
export function tabOf(field: string): LogicFunctionEditorTab {
  if (/^(name|description|timeoutSeconds)/.test(field)) return 'settings';
  if (/^(isTool|toolInputSchema|triggers)/.test(field)) return 'triggers';
  return 'editor';
}
