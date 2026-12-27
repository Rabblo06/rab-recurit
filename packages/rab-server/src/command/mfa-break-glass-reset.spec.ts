import { EntityManager } from 'typeorm';

import { renderMfaSecurityNoticeEmail } from '../engine/core-modules/email/templates';
import { CliUserCandidate } from './cli-user-lookup';
import {
  MFA_BREAK_GLASS_COMMAND,
  MFA_BREAK_GLASS_REVOKE_REASON,
  MfaBreakGlassDeps,
  MfaBreakGlassRefusal,
  parseBreakGlassEmail,
  runMfaBreakGlassReset,
} from './mfa-break-glass-reset.command';
import { readOpsLabelFromFlags } from './ops/ops-run';

const TARGET: CliUserCandidate = { id: '11111111-1111-4111-8111-111111111111', organisation_id: '22222222-2222-4222-8222-222222222222', org_slug: 'acme', email: 'admin@example.com' };
const MANAGER = { tag: 'target-tx' } as unknown as EntityManager;
const SECRETISH = /otpauth|secret|password|token|postgres(ql)?:\/\//i;

interface World {
  candidates: CliUserCandidate[];
  admin: boolean;
  enabled: boolean | null;
  disableResult: boolean;
}

function harness(overrides: Partial<World> = {}) {
  const world: World = { candidates: [TARGET], admin: true, enabled: true, disableResult: true, ...overrides };
  const calls: string[] = [];
  const audits: Array<{ action: string; metadata: Record<string, unknown> }> = [];
  const lines: string[] = [];
  let committed = false;
  const deps: MfaBreakGlassDeps = {
    verifyAppSession: async () => {
      calls.push('verify');
      return { login: 'crewflow_owner', identity: 'test-identity' };
    },
    findUsers: async (email, org) => {
      calls.push(`find:${email}:${org ?? ''}`);
      return world.candidates;
    },
    inTargetTransaction: async (target, fn) => {
      calls.push(`tx:${target.id}`);
      const result = await fn(MANAGER);
      committed = true;
      return result;
    },
    isActivePlatformAdmin: async (m, userId) => {
      expect(m).toBe(MANAGER);
      calls.push(`isAdmin:${userId}`);
      return world.admin;
    },
    twoFactorEnabled: async (_m, userId) => {
      calls.push(`state:${userId}`);
      return world.enabled;
    },
    disableFactor: async (_m, userId) => {
      calls.push(`disable:${userId}`);
      return world.disableResult;
    },
    revokeSessions: async (_m, userId, reason) => {
      calls.push(`revoke:${userId}:${reason}`);
    },
    bumpSecurityVersion: async (_m, userId) => {
      calls.push(`bump:${userId}`);
    },
    endInspectSessions: async (_m, userId) => {
      calls.push(`endInspect:${userId}`);
      return 2;
    },
    recordAudit: async (_m, target, action, metadata) => {
      calls.push(`audit:${action}:${target.id}`);
      audits.push({ action, metadata });
    },
    enqueueNotice: async (_m, target) => {
      calls.push(`notice:${target.id}`);
      return { id: 'outbox-1', organisationId: target.organisation_id };
    },
    publishNotice: (row) => {
      // Only after the target transaction returned (committed).
      expect(committed).toBe(true);
      calls.push(`publish:${row?.id ?? 'none'}`);
    },
    log: (line) => lines.push(line),
  };
  return { deps, calls, audits, lines, world };
}

const label = (mode: 'dry-run' | 'execute') => readOpsLabelFromFlags({ operator: 'Jane Smith', changeRef: 'OPS-119' }, MFA_BREAK_GLASS_COMMAND, mode);

describe('mfa:break-glass-reset (H119)', () => {
  it('with --execute: clears the factor, ends every session, bumps the version, ends inspect sessions, audits, then sends the notice after commit', async () => {
    const h = harness();
    const outcome = await runMfaBreakGlassReset(label('execute'), { email: '  Admin@Example.com ', execute: true }, h.deps);
    expect(outcome).toEqual({ kind: 'reset', endedInspectSessions: 2, notice: { id: 'outbox-1', organisationId: TARGET.organisation_id } });
    expect(h.calls).toEqual([
      'verify',
      'find:admin@example.com:',
      `tx:${TARGET.id}`,
      `isAdmin:${TARGET.id}`,
      `state:${TARGET.id}`,
      `disable:${TARGET.id}`,
      `revoke:${TARGET.id}:${MFA_BREAK_GLASS_REVOKE_REASON}`,
      `bump:${TARGET.id}`,
      `endInspect:${TARGET.id}`,
      `audit:reset:${TARGET.id}`,
      `notice:${TARGET.id}`,
      'publish:outbox-1',
    ]);
    const [audit] = h.audits;
    expect(audit!.metadata).toMatchObject({
      via: 'server_cli',
      actor: 'server_cli',
      command: MFA_BREAK_GLASS_COMMAND,
      endedInspectSessions: 2,
      operationalLabel: { actorId: 'Jane Smith', changeRef: 'OPS-119', command: MFA_BREAK_GLASS_COMMAND, mode: 'execute', path: 'owner-login' },
      databaseVerified: { appLogin: 'crewflow_owner', identity: 'test-identity' },
    });
    expect(h.lines.join('\n')).toMatch(/mode=execute user=11111111-1111-4111-8111-111111111111 organisation=acme/);
    expect(h.lines.join('\n')).not.toMatch(SECRETISH);
    expect(h.lines.join('\n')).not.toContain('admin@example.com');
  });

  it('dry-run (the default) reads only: no disable, no revoke, no audit, no notice', async () => {
    const h = harness();
    const outcome = await runMfaBreakGlassReset(label('dry-run'), { email: 'admin@example.com' }, h.deps);
    expect(outcome).toEqual({ kind: 'would_reset' });
    expect(h.calls).toEqual(['verify', 'find:admin@example.com:', `tx:${TARGET.id}`, `isAdmin:${TARGET.id}`, `state:${TARGET.id}`]);
    expect(h.audits).toEqual([]);
    expect(h.lines.join('\n')).toMatch(/mode=dry-run .*Nothing was written; re-run with --execute/);
  });

  it('refuses a user who is not an ACTIVE platform admin (staff, manager, revoked admin): nothing changes; --execute audits the refusal', async () => {
    const h = harness({ admin: false });
    await expect(runMfaBreakGlassReset(label('execute'), { email: 'staff@example.com', execute: true }, h.deps)).rejects.toThrow(
      /not an active platform administrator; this command resets only a platform administrator\. Nothing was changed\./,
    );
    expect(h.calls.filter((c) => /^(disable|revoke|bump|endInspect|notice|publish)/.test(c))).toEqual([]);
    expect(h.audits).toEqual([expect.objectContaining({ action: 'refused', metadata: expect.objectContaining({ refusal: 'not_platform_admin', via: 'server_cli' }) })]);

    const dry = harness({ admin: false });
    await expect(runMfaBreakGlassReset(label('dry-run'), { email: 'staff@example.com' }, dry.deps)).rejects.toBeInstanceOf(MfaBreakGlassRefusal);
    expect(dry.audits).toEqual([]);
  });

  it('refuses when two-factor is not on, or the account is not visible: nothing changes', async () => {
    for (const enabled of [false, null]) {
      const h = harness({ enabled });
      await expect(runMfaBreakGlassReset(label('execute'), { email: 'admin@example.com', execute: true }, h.deps)).rejects.toBeInstanceOf(MfaBreakGlassRefusal);
      expect(h.calls.filter((c) => /^(disable|revoke|bump|endInspect|notice|publish)/.test(c))).toEqual([]);
      expect(h.audits.map((a) => a.metadata.refusal)).toEqual([enabled === false ? 'not_enabled' : 'not_found']);
    }
  });

  it('a factor that disappeared between the read and the write rolls the whole transaction back (throws inside it)', async () => {
    const h = harness({ disableResult: false });
    await expect(runMfaBreakGlassReset(label('execute'), { email: 'admin@example.com', execute: true }, h.deps)).rejects.toThrow(/switched off while this ran/);
    expect(h.calls.filter((c) => /^(revoke|bump|endInspect|audit|notice|publish)/.test(c))).toEqual([]);
  });

  it('resets only ONE named user: no match and more than one match are refused before any transaction', async () => {
    const none = harness({ candidates: [] });
    await expect(runMfaBreakGlassReset(label('execute'), { email: 'nobody@example.com', execute: true }, none.deps)).rejects.toThrow(/no live user has that email/);
    expect(none.calls.some((c) => c.startsWith('tx:'))).toBe(false);

    const two = harness({ candidates: [TARGET, { ...TARGET, id: '33333333-3333-4333-8333-333333333333', organisation_id: '44444444-4444-4444-8444-444444444444', org_slug: 'other' }] });
    await expect(runMfaBreakGlassReset(label('execute'), { email: 'admin@example.com', execute: true }, two.deps)).rejects.toThrow(/matches 2 users[\s\S]*--org acme[\s\S]*--org other/);
    expect(two.calls.some((c) => c.startsWith('tx:'))).toBe(false);

    const scoped = harness();
    await runMfaBreakGlassReset(label('dry-run'), { email: 'admin@example.com', org: ' acme ' }, scoped.deps);
    expect(scoped.calls).toContain('find:admin@example.com:acme');
  });

  it('validates --email and --org before touching the database', async () => {
    for (const email of [undefined, '', '   ', 'no-at-sign', 'a@b@c', 'admin@exa mple.com', 'admin@exa\tmple.com', 'admin@exa\u0000mple.com', 'x"@example.com', `${'a'.repeat(250)}@example.com`]) {
      const h = harness();
      await expect(runMfaBreakGlassReset(label('dry-run'), { email }, h.deps)).rejects.toThrow(/needs --email/);
      expect(h.calls).toEqual([]);
    }
    const h = harness();
    await expect(runMfaBreakGlassReset(label('dry-run'), { email: 'admin@example.com', org: "acme'; --" }, h.deps)).rejects.toThrow(/--org must be an organisation slug/);
    expect(h.calls).toEqual([]);
    expect(parseBreakGlassEmail(' Admin@Example.COM ')).toBe('admin@example.com');
  });

  it('the notice tells the account what happened and never carries a code, secret or link', () => {
    const rendered = renderMfaSecurityNoticeEmail({ firstName: 'Ana', kind: 'reset_by_server' });
    const text = JSON.stringify(rendered);
    expect(text).toMatch(/Two-factor authentication was reset on your Crewflow account/);
    expect(text).toMatch(/signed out on every device/);
    expect(text).toMatch(/tell your other platform administrator or your security contact/);
    expect(text).not.toMatch(/https?:\/\/|otpauth|secret/i);
  });
});
