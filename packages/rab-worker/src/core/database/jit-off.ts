/**
 * The transaction-local JIT-off select item for the Worker's own binding statements (owner decision 2026-12-09; the SQL is
 * owner-approved, SQL-REVIEW §64/§85). It is the Worker's copy of rab-server's `JIT_OFF_SET_CONFIG`
 * (database/postgres/jit-off.ts): the Worker reaches rab-server only through engine/worker-shared/, whose run-time
 * re-exports are fenced by an owner-reviewed allow-list (worker-shared-reexports.spec.ts), so it keeps its own constant
 * instead of opening a new re-export. jit-off.spec.ts next to this file pins it to rab-server's value byte for byte.
 */
export const JIT_OFF_SET_CONFIG = `set_config('jit', 'off', true)`;
