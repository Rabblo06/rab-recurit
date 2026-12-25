import type { InputParseResult, Limits, ParseResult, Program, ReadPort, RunResult } from '../runner/runner.contract';
import type { LogicFunctionRunner } from './interfaces/logic-function-runner.port';
import type { LogicFunctionDriver } from './interfaces/logic-function-driver.interface';

/** The safe expression-language driver: a thin adapter over be-runner's parser and allow-list interpreter. */
export class ExpressionLogicFunctionDriver implements LogicFunctionDriver {
  readonly kind = 'expression' as const;

  constructor(private readonly runner: LogicFunctionRunner) {}

  parse(source: string, limits: Limits): ParseResult {
    return this.runner.parse(source, limits);
  }

  parseInput(text: string, limits: Limits): InputParseResult {
    return this.runner.parseInput(text, limits);
  }

  evaluate(program: Program, input: unknown, port: ReadPort, limits: Limits, signal: AbortSignal): Promise<RunResult> {
    return this.runner.evaluate(program, input, port, limits, signal);
  }
}
