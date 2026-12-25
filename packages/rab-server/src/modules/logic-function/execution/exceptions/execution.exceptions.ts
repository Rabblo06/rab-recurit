import { HttpException, HttpStatus, NotFoundException, ServiceUnavailableException } from '@nestjs/common';

/**
 * HTTP refusals of a logic-function run. A run that STARTED and failed is not an exception: it answers 200 with
 * `{ ok: false, error: RunnerFailure }` (runner/runner.contract.ts codes and fixed texts) and changes nothing.
 */

/**
 * The uniform 404 (contract: LOGIC_FUNCTION_NOT_FOUND): another member's private function, another organisation's, a
 * deleted one and an unknown or malformed id are indistinguishable (CLAUDE.md: 404, not 403).
 */
export class LogicFunctionNotFoundException extends NotFoundException {
  constructor() {
    super({ statusCode: HttpStatus.NOT_FOUND, code: 'LOGIC_FUNCTION_NOT_FOUND', message: 'Not found.' });
  }
}

/** The uniform 404 of every AI-gate refusal (contract: LOGIC_FUNCTION_NOT_AVAILABLE; which gate refused is never said). */
export class LogicFunctionNotAvailableException extends NotFoundException {
  constructor() {
    super({ statusCode: HttpStatus.NOT_FOUND, code: 'LOGIC_FUNCTION_NOT_AVAILABLE', message: 'Not found.' });
  }
}

/** Too many runs in flight for this person or organisation right now (429, never queued). */
export class LogicFunctionConcurrencyException extends HttpException {
  constructor() {
    super(
      { statusCode: HttpStatus.TOO_MANY_REQUESTS, code: 'CONCURRENCY_LIMIT', retryAfterSeconds: 2, message: 'Another function run is still in progress. Wait for it to finish, then try again.' },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }
}

/** The run limiter cannot vouch for the limit (Redis error / unexpected reply): refused, never allowed (fail closed). */
export class LogicFunctionLimiterUnavailableException extends ServiceUnavailableException {
  constructor() {
    super({ statusCode: HttpStatus.SERVICE_UNAVAILABLE, code: 'RATE_LIMIT_UNAVAILABLE', message: 'This is temporarily unavailable. Try again in a moment.' });
  }
}
