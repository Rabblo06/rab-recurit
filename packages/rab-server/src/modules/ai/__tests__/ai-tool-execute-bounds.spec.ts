import { PermissionFlag } from '@rab/shared';

import { EXECUTE_TOOL_INPUT, learnedToolOf } from '../tools/ai-meta-tools';
import { AI_EXECUTE_MAX_ARGS_DEPTH, withinExecuteArgsBounds } from '../tools/ai-tool-args-bounds';
import { AI_EXECUTE_MAX_ARGS_BYTES } from '../tools/ai-tool.constants';
import { AiToolDefinition } from '../tools/ai-tool.types';
import { ALL_FLAGS, buildRegistry, dataOf, fakeChecker, runContext } from '../../../__tests__/support/ai/tool-fakes';

/**
 * BUG-026: the built-in `execute_tool` path bounds the model's `args` (depth and size, iteratively) before any parser or
 * JSON.stringify sees them, and a throw from the parse is the same audited `invalid_input` — never an SDK error.
 */

/** `{ a: { a: … } }` nested `levels` deep (built iteratively: no recursion in the test either). */
function nested(levels: number): Record<string, unknown> {
  const root: Record<string, unknown> = {};
  let cur = root;
  for (let i = 1; i < levels; i++) {
    const next: Record<string, unknown> = {};
    cur.a = next;
    cur = next;
  }
  return root;
}

/** The deepest object/array nesting of a JSON value (the value itself is level 1 when it is an object). */
function depthOf(value: unknown): number {
  let max = 0;
  const stack: Array<[unknown, number]> = [[value, 1]];
  while (stack.length) {
    const [v, d] = stack.pop()!;
    if (v === null || typeof v !== 'object') continue;
    max = Math.max(max, d);
    for (const inner of Object.values(v as Record<string, unknown>)) stack.push([inner, d + 1]);
  }
  return max;
}

describe('BUG-026: execute_tool args are bounded before parsing, and fail closed', () => {
  const setup = async () => {
    const ctx = buildRegistry();
    const run = runContext();
    const checker = fakeChecker(ALL_FLAGS);
    const binding = await ctx.registry.forTurn(run, checker);
    const exec = (raw: unknown) => ctx.registry.executeByName(run, checker, binding.permitted, raw);
    return { ...ctx, run, checker, exec };
  };

  it('the hostile input really is hostile: JSON.stringify of 200 000 levels throws a RangeError', () => {
    expect(() => JSON.stringify(nested(200_000))).toThrow(RangeError);
  });

  it('extremely nested args are the audited invalid_input (no throw, no service call, no permission re-check)', async () => {
    const { exec, svc, run, audits, checker } = await setup();
    const out = await exec({ name: 'find_shifts', args: { from: '2026-10-26', to: '2026-10-31', deep: nested(200_000) } });
    expect(dataOf(out)).toEqual({ error: 'invalid_input', issues: [] });
    expect(svc.calls).toEqual([]);
    expect(checker.assertStillAllowed).not.toHaveBeenCalledWith(PermissionFlag.SCHEDULE_VIEW);
    expect(run.calls).toEqual([expect.objectContaining({ name: 'find_shifts', outcome: 'invalid_input', rows: null })]);
    expect(audits.map((a) => [a.action, a.metadata.tool, a.metadata.outcome])).toEqual([['ai.tool_denied', 'find_shifts', 'invalid_input']]);
  });

  it('nesting just past the bound is refused the same way, for a name that is not offered too', async () => {
    const { exec, svc, audits } = await setup();
    expect(dataOf(await exec({ name: 'find_shifts', args: nested(AI_EXECUTE_MAX_ARGS_DEPTH + 1) }))).toEqual({ error: 'invalid_input', issues: [] });
    expect(dataOf(await exec({ name: 'xyzzy_nothing', args: nested(200_000) }))).toMatchObject({ error: 'invalid_input' });
    expect(svc.calls).toEqual([]);
    expect(audits.map((a) => [a.metadata.tool, a.metadata.outcome])).toEqual([
      ['find_shifts', 'invalid_input'],
      ['xyzzy_nothing', 'invalid_input'],
    ]);
  });

  it('a normal call still runs (the bound never refuses what the tools accept)', async () => {
    const { exec, svc } = await setup();
    const out = await exec({ name: 'find_shifts', args: { from: '2026-10-26', to: '2026-10-31', statuses: ['open'] } });
    expect(dataOf(out)).toMatchObject({ total: 2 });
    expect(svc.calls).toEqual(['assistantFindShifts']);
  });

  it('every built-in read tool’s published input schema is far inside the depth bound', () => {
    // The registry's own built-in definitions (the same objects learn_tools publishes).
    const defs = (buildRegistry().registry as unknown as { definitions: AiToolDefinition[] }).definitions;
    expect(defs.length).toBeGreaterThanOrEqual(12);
    for (const def of defs) {
      const schema = learnedToolOf(def).inputSchema;
      // A JSON schema nests about 2 levels per data level (properties → field, items → element): at most 3 data levels.
      expect([def.name, depthOf(schema) <= 2 * 3]).toEqual([def.name, true]);
    }
  });

  it('withinExecuteArgsBounds: depth 8 passes, 9 fails; the size is a lower bound of the JSON bytes; non-object args pass to the strict parse', () => {
    expect(withinExecuteArgsBounds({ args: nested(AI_EXECUTE_MAX_ARGS_DEPTH) })).toBe(true);
    expect(withinExecuteArgsBounds({ args: nested(AI_EXECUTE_MAX_ARGS_DEPTH + 1) })).toBe(false);
    expect(withinExecuteArgsBounds({ args: { s: 'x'.repeat(AI_EXECUTE_MAX_ARGS_BYTES) } })).toBe(false);
    expect(withinExecuteArgsBounds({ args: Array.from({ length: AI_EXECUTE_MAX_ARGS_BYTES + 1 }, () => 0) })).toBe(false);
    const fits = { s: 'x'.repeat(100), list: [1, 2, 3] };
    expect(withinExecuteArgsBounds({ args: fits })).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(fits))).toBeLessThanOrEqual(AI_EXECUTE_MAX_ARGS_BYTES);
    for (const raw of [null, 'x', 1, [], { args: 'x' }, { args: null }, {}]) expect(withinExecuteArgsBounds(raw)).toBe(true);
  });

  it('EXECUTE_TOOL_INPUT itself never throws on unserialisable args: the byte refine fails closed', () => {
    const r = EXECUTE_TOOL_INPUT.safeParse({ name: 'find_shifts', args: { deep: nested(200_000) } });
    expect(r.success).toBe(false);
    expect(EXECUTE_TOOL_INPUT.safeParse({ name: 'find_shifts', args: { n: 10n } }).success).toBe(false);
  });
});
