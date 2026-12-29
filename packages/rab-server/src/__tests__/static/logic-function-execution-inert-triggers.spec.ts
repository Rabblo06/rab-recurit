import 'reflect-metadata';

import * as fs from 'fs';
import * as path from 'path';

import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';

import { LogicFunctionLookupsController } from '../../modules/logic-function/logic-function-permission/controllers/logic-function-lookups.controller';
import { LogicFunctionTestController } from '../../modules/logic-function/logic-function-executor/controllers/logic-function-test.controller';
import { LOGIC_FUNCTION_TRIGGER_AVAILABILITY } from '../../modules/logic-function/logic-function-trigger/constants/trigger-availability';

/**
 * apps-fn be-exec: manual triggers are INERT outside Test, and the execution code stays inside its fences.
 *
 *   1. The execution controllers expose exactly three routes: POST `rest/v1/logic-functions/test` (an unsaved draft),
 *      POST `rest/v1/logic-functions/:id/test` (the caller's own saved function) and the read-only GET
 *      `rest/v1/logic-function-lookups` (the Guided picker). No PUT / PATCH / DELETE / ALL, no other GET.
 *      Only the AI tool trigger is live; HTTP, Cron, Database event and Workflow action are Coming soon.
 *   2. No execution source registers a schedule, an interval, an event listener, a queue processor or a message handler:
 *      a saved HTTP / cron / database / workflow trigger can never fire a run.
 *   3. No execution source reads the rate-limit bypass flag, flushes or scans Redis, calls a model, or builds SQL text.
 */
const LOGIC_FUNCTION_DIR = path.resolve(__dirname, '../../modules/logic-function');
/** The execution side, in Twenty's layout (one folder per concern). */
const EXECUTION_DIRS = [
  'logic-function-executor',
  'logic-function-execution-throttle',
  'logic-function-permission',
  'logic-function-drivers',
  'logic-function-trigger',
  'logic-function-tool-provider',
].map((dir) => path.join(LOGIC_FUNCTION_DIR, dir));

function productionSources(dir: string): Array<{ file: string; text: string }> {
  const out: Array<{ file: string; text: string }> = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== '__tests__') out.push(...productionSources(full));
    } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts')) {
      out.push({ file: path.relative(LOGIC_FUNCTION_DIR, full), text: fs.readFileSync(full, 'utf8') });
    }
  }
  return out;
}

describe('logic-function execution: manual triggers inert, fences held (static)', () => {
  const sources = EXECUTION_DIRS.flatMap((dir) => productionSources(dir));

  it('finds the execution sources', () => {
    expect(sources.length).toBeGreaterThanOrEqual(8);
  });

  const routesOf = (controller: object) => {
    const proto = (controller as { prototype: Record<string, unknown> }).prototype;
    return Object.getOwnPropertyNames(proto)
      .filter((name) => name !== 'constructor' && typeof proto[name] === 'function' && Reflect.hasMetadata(PATH_METADATA, proto[name] as object))
      .map((name) => ({ path: Reflect.getMetadata(PATH_METADATA, proto[name] as object) as string, method: Reflect.getMetadata(METHOD_METADATA, proto[name] as object) as RequestMethod }))
      .sort((x, y) => x.path.localeCompare(y.path));
  };

  it('the Test controller has exactly the two POST Test routes', () => {
    expect(Reflect.getMetadata(PATH_METADATA, LogicFunctionTestController)).toBe('rest/v1/logic-functions');
    expect(routesOf(LogicFunctionTestController)).toEqual([
      { path: ':id/test', method: RequestMethod.POST },
      { path: 'test', method: RequestMethod.POST },
    ]);
  });

  it('the lookups controller has exactly one GET, on its own path (never shadowed by be-core GET logic-functions/:id)', () => {
    expect(Reflect.getMetadata(PATH_METADATA, LogicFunctionLookupsController)).toBe('rest/v1/logic-function-lookups');
    expect(routesOf(LogicFunctionLookupsController)).toEqual([{ path: '/', method: RequestMethod.GET }]);
  });

  it('the Worker entry module mounts no controller (no HTTP route in the Worker)', () => {
    // Read as text: importing the module graph here would boot the environment validation.
    const worker = sources.find((s) => s.file === path.join('logic-function-executor', 'logic-function-worker.module.ts'));
    expect(worker?.text).toMatch(/LogicFunctionExecutionModule\.register\(\{[^}]*\],\s*http:\s*false\s*\}\)/);
    expect(worker?.text).not.toMatch(/controllers\s*:/);
  });

  it('only the AI tool trigger is live; the other four are Coming soon', () => {
    expect(LOGIC_FUNCTION_TRIGGER_AVAILABILITY).toEqual({ aiTool: 'live', http: 'coming_soon', cron: 'coming_soon', database: 'coming_soon', workflow: 'coming_soon' });
  });

  it('no execution source reads the HTTP / Cron / Database / Workflow trigger settings (no run path for them)', () => {
    expect(sources.filter((s) => /triggers\??\.(http|cron|database|workflow)\b/.test(s.text)).map((s) => s.file)).toEqual([]);
  });

  it.each([
    ['a schedule', /@(Cron|Interval|Timeout)\s*\(|SchedulerRegistry|setInterval\s*\(/],
    ['an event listener', /@OnEvent\s*\(|EventEmitter2|\.on\(\s*['"](?!close['"])/],
    ['a queue processor or message handler', /@(Processor|Process|EventPattern|MessagePattern)\s*\(|new\s+Worker\s*\(|BullModule/],
    ['another HTTP verb', /@(Put|Patch|Delete|All)\s*\(|@Get\s*\(\s*['"`]/],
  ])('no execution source registers %s', (_label, pattern) => {
    expect(sources.filter((s) => pattern.test(s.text)).map((s) => s.file)).toEqual([]);
  });

  it.each([
    ['the rate-limit bypass flag', /RAB_DISABLE_RATE_LIMIT|rateLimitBypass|isRateLimitBypassed/],
    ['a Redis flush or scan', /\b(flushall|flushdb|FLUSHALL|FLUSHDB)\b|(?<!Object)\.(scan|keys)\s*\(|['"](SCAN|KEYS)['"]/],
    ['the model side', /ModelGatewayService|AiTurnRunnerService|AI_LANGUAGE_MODEL_FACTORY|streamText|generateText/],
    ['SQL text', /\.query\s*\(|createQueryBuilder|\bSELECT\s+[\w*]|\bINSERT\s+INTO\b|\bUPDATE\s+\w+\s+SET\b|\bDELETE\s+FROM\b/i],
  ])('no execution source touches %s', (_label, pattern) => {
    expect(sources.filter((s) => pattern.test(s.text)).map((s) => s.file)).toEqual([]);
  });
});
