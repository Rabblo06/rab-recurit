import type { EvaluateFn, ParseFn, ParseInputFn } from '../../runner/runner.contract';

/**
 * The be-runner entry points the execution services call (runner/runner.contract.ts). Injected (not imported directly)
 * so the unit specs drive the execution services with a scripted runner and the module binds the real one in ONE place.
 */
export interface LogicFunctionRunner {
  parse: ParseFn;
  parseInput: ParseInputFn;
  evaluate: EvaluateFn;
}

export const LOGIC_FUNCTION_RUNNER = Symbol('LOGIC_FUNCTION_RUNNER');
