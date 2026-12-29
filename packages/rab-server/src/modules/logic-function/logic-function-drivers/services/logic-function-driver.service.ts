import { Inject, Injectable } from '@nestjs/common';

import { AiConfigService } from '../../../ai/services/ai-config.service';
import { LOGIC_FUNCTION_RUNNER, LogicFunctionRunner } from '../interfaces/logic-function-runner.port';
import { DisabledLogicFunctionDriver } from '../disabled.driver';
import { ExpressionLogicFunctionDriver } from '../expression.driver';
import type { LogicFunctionDriver } from '../interfaces/logic-function-driver.interface';

/**
 * Picks the driver for ONE run, read at run time (never cached at boot): the disabled driver while the platform AI
 * switch is off, otherwise the safe expression driver. The organisation switch and every other gate are the permission
 * service's job; this is the platform-level backstop (defence in depth if a gate were ever skipped). The runner is the
 * LOGIC_FUNCTION_RUNNER binding (be-runner's LogicFunctionRunnerService, bound once in LogicFunctionRunnerModule).
 */
@Injectable()
export class LogicFunctionDriverService {
  private readonly disabled = new DisabledLogicFunctionDriver();
  private readonly expression: ExpressionLogicFunctionDriver;

  constructor(
    private readonly config: AiConfigService,
    @Inject(LOGIC_FUNCTION_RUNNER) runner: LogicFunctionRunner,
  ) {
    this.expression = new ExpressionLogicFunctionDriver(runner);
  }

  driver(): LogicFunctionDriver {
    let enabled = false;
    try {
      enabled = this.config.enabled === true;
    } catch {
      enabled = false;
    }
    return enabled ? this.expression : this.disabled;
  }
}
