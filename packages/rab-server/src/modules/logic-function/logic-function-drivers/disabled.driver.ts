import type { InputParseResult, ParseResult, RunResult } from '../runner/runner.contract';
import type { LogicFunctionDriver } from './interfaces/logic-function-driver.interface';

/** Thrown by every method of the disabled driver: nothing is parsed, read or evaluated (fail closed). */
export class LogicFunctionDriverDisabledError extends Error {
  constructor() {
    super('logic-function execution is disabled');
    this.name = 'LogicFunctionDriverDisabledError';
  }
}

/** The driver while the platform AI switch is off. The executor checks `kind` first; any direct call still refuses. */
export class DisabledLogicFunctionDriver implements LogicFunctionDriver {
  readonly kind = 'disabled' as const;

  parse(): ParseResult {
    throw new LogicFunctionDriverDisabledError();
  }

  parseInput(): InputParseResult {
    throw new LogicFunctionDriverDisabledError();
  }

  evaluate(): Promise<RunResult> {
    return Promise.reject(new LogicFunctionDriverDisabledError());
  }
}
