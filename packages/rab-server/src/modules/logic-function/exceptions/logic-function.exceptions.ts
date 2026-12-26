import { BadRequestException, ConflictException, HttpStatus, NotFoundException } from '@nestjs/common';

import { LOGIC_FUNCTION_LIMITS, LogicFunctionProblem } from '../contract/logic-function.contract';
import { LogicFunctionErrorCode } from '../constants/logic-function.constants';

/**
 * Logic function error shapes (contract: "Errors"). Bodies carry a stable `code` and a FIXED message — never a name, a
 * description, source text or any other value the caller sent, so nothing a user typed is reflected into an error.
 */

/** Not yours, not in this workspace, deleted, or a malformed id: the same 404 (a 403 would confirm the row exists). */
export class LogicFunctionNotFoundException extends NotFoundException {
  constructor() {
    super({ statusCode: HttpStatus.NOT_FOUND, code: LogicFunctionErrorCode.NOT_FOUND, message: 'Not found.' });
  }
}

/** An AI gate refused (ai.use, workspace, eligibility, platform switch, organisation switch): which one is never said. */
export class LogicFunctionNotAvailableException extends NotFoundException {
  constructor() {
    super({ statusCode: HttpStatus.NOT_FOUND, code: LogicFunctionErrorCode.NOT_AVAILABLE, message: 'Not found.' });
  }
}

export class LogicFunctionInvalidException extends BadRequestException {
  constructor(readonly problems: LogicFunctionProblem[]) {
    const timeoutOnly = problems.length > 0 && problems.every((p) => p.field === 'timeoutSeconds');
    super({
      statusCode: HttpStatus.BAD_REQUEST,
      code: timeoutOnly ? LogicFunctionErrorCode.TIMEOUT_INVALID : LogicFunctionErrorCode.INVALID,
      message: timeoutOnly
        ? `Set the timeout to a whole number of seconds between ${LOGIC_FUNCTION_LIMITS.timeoutMinSeconds} and ${LOGIC_FUNCTION_LIMITS.timeoutMaxSeconds}.`
        : 'The function is not valid.',
      problems,
    });
  }
}

export class LogicFunctionNameTakenException extends ConflictException {
  constructor() {
    super({ statusCode: HttpStatus.CONFLICT, code: LogicFunctionErrorCode.NAME_TAKEN, message: 'You already have a function with this name. Choose a unique function name.' });
  }
}

export class LogicFunctionVersionConflictException extends ConflictException {
  constructor() {
    super({
      statusCode: HttpStatus.CONFLICT,
      code: LogicFunctionErrorCode.VERSION_CONFLICT,
      message: 'This function changed since you opened it. Reload it to see the latest version.',
    });
  }
}

/** Turning AI tool on for one more function than the chat can offer (create or update). */
export class LogicFunctionToolLimitException extends ConflictException {
  constructor() {
    super({
      statusCode: HttpStatus.CONFLICT,
      code: LogicFunctionErrorCode.TOOL_LIMIT,
      message: `You can have AI tool turned on for at most ${LOGIC_FUNCTION_LIMITS.maxToolsPerOwner} functions. Turn it off for another function first.`,
    });
  }
}

export class LogicFunctionLimitReachedException extends ConflictException {
  constructor() {
    super({
      statusCode: HttpStatus.CONFLICT,
      code: LogicFunctionErrorCode.LIMIT_REACHED,
      message: `You can have at most ${LOGIC_FUNCTION_LIMITS.maxPerOwner} functions. Delete one before creating another.`,
    });
  }
}
