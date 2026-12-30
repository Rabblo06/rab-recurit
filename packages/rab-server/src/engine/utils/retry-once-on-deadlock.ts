/**
 * #557 delta review L2: one retry when PostgreSQL aborts a transaction as a deadlock victim (SQLSTATE 40P01).
 *
 * `OwnEmailChangeService.request()` locks the user row and then the open email-change request (supersede). The security
 * reactions that cancel that request (two-factor on, two-factor off) lock the request first and then the user row. When
 * both run at once for the same account, PostgreSQL aborts one of them. The whole transaction is rolled back, so nothing
 * is half-written, but the owner's reaction would answer 500. Running the same transaction once more is safe: it starts
 * from a clean state, re-reads everything and re-checks every rule.
 *
 * `run` must start a NEW transaction each time it is called (pass the `runInTenantContext(...)` call itself, never work
 * inside an open transaction). Exactly one retry; any other error, or a second deadlock, is thrown unchanged.
 */
export const DEADLOCK_DETECTED = '40P01';

export function isDeadlock(error: unknown): boolean {
  const e = error as { code?: unknown; driverError?: { code?: unknown } } | null | undefined;
  return e?.code === DEADLOCK_DETECTED || e?.driverError?.code === DEADLOCK_DETECTED;
}

export async function retryOnceOnDeadlock<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (!isDeadlock(error)) throw error;
    return run();
  }
}
