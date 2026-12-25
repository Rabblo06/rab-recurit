import 'reflect-metadata';

import * as fs from 'fs';
import * as path from 'path';

import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';

import { LogicFunctionTestController } from '../../modules/logic-function/execution/controllers/logic-function-test.controller';

/**
 * apps-fn be-exec: manual triggers are INERT outside Test, and the execution code stays inside its fences.
 *
 *   1. The execution controller exposes exactly two routes, both POST: `rest/v1/logic-functions/test` (an unsaved draft)
 *      and `rest/v1/logic-functions/:id/test` (the caller's own saved function). No GET / PUT / PATCH / DELETE / ALL.
 *   2. No execution source registers a schedule, an interval, an event listener, a queue processor or a message handler:
 *      a saved HTTP / cron / database / workflow trigger can never fire a run.
 *   3. No execution source reads the rate-limit bypass flag, flushes or scans Redis, calls a model, or builds SQL text.
 */
const EXECUTION_DIR = path.resolve(__dirname, '../../modules/logic-function/execution');

function productionSources(dir: string): Array<{ file: string; text: string }> {
  const out: Array<{ file: string; text: string }> = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== '__tests__') out.push(...productionSources(full));
    } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts')) {
      out.push({ file: path.relative(EXECUTION_DIR, full), text: fs.readFileSync(full, 'utf8') });
    }
  }
  return out;
}

describe('logic-function execution: manual triggers inert, fences held (static)', () => {
  const sources = productionSources(EXECUTION_DIR);

  it('finds the execution sources', () => {
    expect(sources.length).toBeGreaterThanOrEqual(8);
  });

  it('the controller has exactly the two POST Test routes', () => {
    expect(Reflect.getMetadata(PATH_METADATA, LogicFunctionTestController)).toBe('rest/v1/logic-functions');
    const proto = LogicFunctionTestController.prototype as unknown as Record<string, unknown>;
    const routes = Object.getOwnPropertyNames(proto)
      .filter((name) => name !== 'constructor' && typeof proto[name] === 'function' && Reflect.hasMetadata(PATH_METADATA, proto[name] as object))
      .map((name) => ({ path: Reflect.getMetadata(PATH_METADATA, proto[name] as object) as string, method: Reflect.getMetadata(METHOD_METADATA, proto[name] as object) as RequestMethod }));
    expect(routes.sort((a, b) => a.path.localeCompare(b.path))).toEqual([
      { path: ':id/test', method: RequestMethod.POST },
      { path: 'test', method: RequestMethod.POST },
    ]);
  });

  it.each([
    ['a schedule', /@(Cron|Interval|Timeout)\s*\(|SchedulerRegistry|setInterval\s*\(/],
    ['an event listener', /@OnEvent\s*\(|EventEmitter2|\.on\(\s*['"](?!close['"])/],
    ['a queue processor or message handler', /@(Processor|Process|EventPattern|MessagePattern)\s*\(|new\s+Worker\s*\(|BullModule/],
    ['another HTTP verb', /@(Get|Put|Patch|Delete|All)\s*\(/],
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
