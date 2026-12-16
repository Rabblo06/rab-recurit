import { JIT_OFF_SET_CONFIG as SERVER_JIT_OFF_SET_CONFIG } from '@rab/server/database/postgres/jit-off';

import { JIT_OFF_SET_CONFIG } from './jit-off';

describe("the Worker's JIT-off select item (core/database/jit-off.ts)", () => {
  it("is byte-identical to rab-server's constant and to the approved text (SQL-REVIEW §64/§85)", () => {
    expect(JIT_OFF_SET_CONFIG).toBe(SERVER_JIT_OFF_SET_CONFIG);
    expect(JIT_OFF_SET_CONFIG).toBe(`set_config('jit', 'off', true)`);
  });
});
