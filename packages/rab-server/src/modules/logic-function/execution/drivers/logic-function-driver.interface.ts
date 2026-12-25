import type { InputParseResult, Limits, ParseResult, Program, ReadPort, RunResult } from '../../runner/runner.contract';

/**
 * How a logic function is evaluated (the driver pattern of Twenty's logic-function drivers, re-implemented: Crewflow never
 * runs user JavaScript, in a Lambda, a child process or anywhere else). Exactly two drivers exist:
 *   `expression` — the safe expression-language runner (be-runner): no eval, shell, filesystem, network, environment or
 *                  SQL; its only way out is the ReadPort of permitted read-only Crewflow lookups.
 *   `disabled`   — selected while the platform AI switch is off: it evaluates nothing, and the executor refuses the run
 *                  with the uniform 404 before it takes a rate or concurrency slot.
 */
export interface LogicFunctionDriver {
  readonly kind: 'expression' | 'disabled';
  parse(source: string, limits: Limits): ParseResult;
  parseInput(text: string, limits: Limits): InputParseResult;
  evaluate(program: Program, input: unknown, port: ReadPort, limits: Limits, signal: AbortSignal): Promise<RunResult>;
}
