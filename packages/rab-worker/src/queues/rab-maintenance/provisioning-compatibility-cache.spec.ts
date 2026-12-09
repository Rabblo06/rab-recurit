import { ProvisioningCompatibilityCache } from './provisioning-compatibility-cache';

/**
 * Idle-quiet G: the cached verdict of the provisioner-strict schema check. The full check is the authority; the fingerprint
 * only says "nothing changed since the full check whose verdict is cached". Fail closed throughout.
 */
const refusal = (message: string) => Object.assign(new Error(message), { name: 'SchemaCompatibilityError' });
const query = async () => [];

function cache(fingerprints: string[], full: jest.Mock) {
  const reads = [...fingerprints];
  const fingerprint = jest.fn(async () => {
    const next = reads.shift();
    if (next === undefined) throw new Error('no more fingerprints scripted');
    return next;
  });
  return { c: new ProvisioningCompatibilityCache({ fullCheck: full, fingerprint }), fingerprint };
}

describe('ProvisioningCompatibilityCache (idle-quiet G)', () => {
  it('first assess runs the full check; an unchanged fingerprint reuses the verdict without it', async () => {
    const full = jest.fn(async () => undefined);
    const { c } = cache(['f1', 'f1', 'f1', 'f1'], full);
    await expect(c.assess(query)).resolves.toEqual({ compatible: true, full: true });
    await expect(c.assess(query)).resolves.toEqual({ compatible: true, full: false });
    await expect(c.assess(query)).resolves.toEqual({ compatible: true, full: false });
    expect(full).toHaveBeenCalledTimes(1);
  });

  it('a refusal is cached as a refusal (an unchanged incompatible database stays refused)', async () => {
    const full = jest.fn(async () => {
      throw refusal('ledger ahead');
    });
    const { c } = cache(['f1', 'f1', 'f1'], full);
    await expect(c.assess(query)).resolves.toEqual({ compatible: false, full: true, refusal: 'ledger ahead' });
    await expect(c.assess(query)).resolves.toEqual({ compatible: false, full: false, refusal: 'ledger ahead' });
    expect(full).toHaveBeenCalledTimes(1);
  });

  it('a changed fingerprint re-runs the full check (and its new verdict wins)', async () => {
    const full = jest.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(refusal('unknown provision function'));
    const { c } = cache(['f1', 'f1', 'f2', 'f2'], full);
    await expect(c.assess(query)).resolves.toMatchObject({ compatible: true });
    await expect(c.assess(query)).resolves.toEqual({ compatible: false, full: true, refusal: 'unknown provision function' });
    expect(full).toHaveBeenCalledTimes(2);
  });

  it('the database moved while the full check ran: this cycle gets that verdict, but nothing is cached', async () => {
    const full = jest.fn(async () => undefined);
    const { c } = cache(['f1', 'f2', 'f2', 'f2'], full);
    await expect(c.assess(query)).resolves.toEqual({ compatible: true, full: true });
    expect(c.hasVerdict).toBe(false);
    await expect(c.assess(query)).resolves.toEqual({ compatible: true, full: true }); // full check again
    expect(full).toHaveBeenCalledTimes(2);
  });

  it('ABUSE: an unreadable fingerprint or a full-check error that is not a refusal throws (the cycle fails, nothing is provisioned) and caches nothing', async () => {
    const broken = new ProvisioningCompatibilityCache({ fullCheck: jest.fn(), fingerprint: async () => Promise.reject(Object.assign(new Error('permission denied'), { code: '42501' })) });
    await expect(broken.assess(query)).rejects.toThrow('permission denied');
    const full = jest.fn(async () => {
      throw new Error('connection terminated');
    });
    const { c } = cache(['f1', 'f1'], full);
    await expect(c.assess(query)).rejects.toThrow('connection terminated');
    expect(c.hasVerdict).toBe(false);
  });
});
