import type { Position } from './ast';
import { RUNNER_ERROR_MESSAGES, type RunnerErrorCode, type RunnerFailure } from './runner.contract';

/**
 * The only error the runner raises on purpose. Its message is user-facing: written by us, naming the construct or limit,
 * and quoting at most the function owner's own identifiers (truncated). Anything else caught is reported as INTERNAL
 * with the fixed message, never its own text.
 */
export class RunnerError extends Error {
  readonly code: RunnerErrorCode;
  readonly pos: Position | undefined;

  constructor(code: RunnerErrorCode, message?: string, pos?: Position) {
    super(message ?? RUNNER_ERROR_MESSAGES[code]);
    this.name = 'RunnerError';
    this.code = code;
    this.pos = pos;
  }

  toFailure(): RunnerFailure {
    const failure: RunnerFailure = { code: this.code, message: this.message };
    if (this.pos) {
      failure.line = this.pos.line;
      failure.column = this.pos.column;
    }
    return failure;
  }
}

export function fail(code: RunnerErrorCode, message?: string, pos?: Position): never {
  throw new RunnerError(code, message, pos);
}

const MAX_QUOTED_CHARS = 64;

/** Quotes a name from the source or the input for a message: printable ASCII only, truncated. */
export function quote(name: string): string {
  const printable = name.replace(/[^\x20-\x7e]/g, '?');
  const short = printable.length > MAX_QUOTED_CHARS ? `${printable.slice(0, MAX_QUOTED_CHARS)}…` : printable;
  return `“${short}”`;
}
