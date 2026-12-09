/** The query shape of `@rab/server`'s CompatibilityQuery (no deep import here: the reads are injected by the loops). */
export type CompatibilityQuery = (sql: string, params?: unknown[]) => Promise<unknown[]>;

/**
 * Idle-quiet G: the in-process provisioner's schema-compatibility check, made cheap WITHOUT changing what it protects.
 *
 * Before: every provisioning cycle (production: every 5 s) ran the full provisioner-strict check
 * (`checkSchemaCompatibility`, process 'provisioner'), which reads every name in `core.migrations` and the whole 165 KB body
 * of `core.provision_workspace(uuid)` across the wire. Now:
 *
 *   1. Each cycle first reads the server-side FINGERPRINT of those two facts (`readSchemaCompatibilityFingerprint`: a ledger
 *      count and two sha256 hashes computed by PostgreSQL, one row of about 150 bytes).
 *   2. Equal to the fingerprint of the last FULL check → that check's verdict is reused (pass, or the same refusal).
 *   3. Different, or no full check yet (boot) → the FULL check runs, unchanged, on the same session; its verdict is cached
 *      under the fingerprint read BEFORE it, but only when a second fingerprint read AFTER it is equal (nothing moved while it
 *      ran). Otherwise nothing is cached and the next cycle runs the full check again.
 *
 * Fail closed throughout: a fingerprint that cannot be read throws (the cycle fails, nothing is provisioned); an error of the
 * full check that is not a SchemaCompatibilityError throws and caches nothing; a refusal is cached as a refusal, so an
 * incompatible database stays refused, at the price of one fingerprint read per cycle, until it changes. The verdict depends
 * on nothing else that can change while the process runs: the expected migration list, `production` and the code's
 * provision-function literals are constants of this process.
 */
export type CompatibilityVerdict = { compatible: true; full: boolean } | { compatible: false; full: boolean; refusal: string };

export interface ProvisioningCompatibilityCacheOptions {
  /** The full, unchanged check. Throws SchemaCompatibilityError (matched by name) to refuse; any other error propagates. */
  fullCheck: (query: CompatibilityQuery) => Promise<void>;
  /** The server-side fingerprint read (`readSchemaCompatibilityFingerprint`, injected by the loops). */
  fingerprint: (query: CompatibilityQuery) => Promise<string>;
}

export class ProvisioningCompatibilityCache {
  private cached: { fingerprint: string; refusal: string | null } | null = null;
  private readonly fingerprint: (query: CompatibilityQuery) => Promise<string>;

  constructor(private readonly options: ProvisioningCompatibilityCacheOptions) {
    this.fingerprint = options.fingerprint;
  }

  /** Whether a verdict is cached (tests / diagnostics). */
  get hasVerdict(): boolean {
    return this.cached !== null;
  }

  /** Forgets the cached verdict: the next `assess` runs the full check. */
  invalidate(): void {
    this.cached = null;
  }

  async assess(query: CompatibilityQuery): Promise<CompatibilityVerdict> {
    const before = await this.fingerprint(query);
    if (this.cached && this.cached.fingerprint === before) {
      return this.cached.refusal === null ? { compatible: true, full: false } : { compatible: false, full: false, refusal: this.cached.refusal };
    }
    this.cached = null;
    let refusal: string | null = null;
    try {
      await this.options.fullCheck(query);
    } catch (error) {
      if (!(error instanceof Error && error.name === 'SchemaCompatibilityError')) throw error;
      refusal = error.message;
    }
    const after = await this.fingerprint(query);
    if (after === before) this.cached = { fingerprint: before, refusal };
    return refusal === null ? { compatible: true, full: true } : { compatible: false, full: true, refusal };
  }
}
