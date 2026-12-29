import { Injectable } from '@nestjs/common';

import { evaluate, parse, parseInput, runSource } from './runner';
import { DEFAULT_LIMITS, type InputParseResult, type Limits, type ParseResult, type Program, type ReadPort, type RunResult } from './runner.contract';

/**
 * The one Nest provider around the runner, so be-exec can inject it. Stateless and side-effect free: every call is a
 * pure function of its arguments plus whatever the passed ReadPort does. It holds no credentials, opens no
 * connection and reads no configuration.
 */
@Injectable()
export class LogicFunctionRunnerService {
  readonly defaultLimits: Readonly<Limits> = DEFAULT_LIMITS;

  parse(source: string, limits?: Partial<Limits>): ParseResult {
    return parse(source, limits);
  }

  parseInput(text: string, limits?: Partial<Limits>): InputParseResult {
    return parseInput(text, limits);
  }

  evaluate(program: Program, input: unknown, readPort: ReadPort, limits?: Partial<Limits>, signal?: AbortSignal): Promise<RunResult> {
    return evaluate(program, input, readPort, limits, signal);
  }

  run(source: string, input: unknown, readPort: ReadPort, limits?: Partial<Limits>, signal?: AbortSignal): Promise<RunResult> {
    return runSource(source, input, readPort, limits, signal);
  }
}
