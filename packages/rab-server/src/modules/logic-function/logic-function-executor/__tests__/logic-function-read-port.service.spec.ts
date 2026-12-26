import { PermissionFlag } from '@rab/shared';
import { ForbiddenException } from '@nestjs/common';

import { buildRegistry } from '../../../../__tests__/support/ai/tool-fakes';
import { LOGIC_FUNCTION_LOOKUPS, LOGIC_FUNCTION_LOOKUP_BY_NAME } from '../../logic-function-permission/constants/lookup-catalogue';
import { LogicFunctionPermissionService } from '../../logic-function-permission/services/logic-function-permission.service';
import { buildToolInput, LogicFunctionInflightReads, LogicFunctionReadPortFactory, LogicFunctionRunActor, shapeResult } from '../services/logic-function-read-port.service';

const actor: LogicFunctionRunActor = {
  organisationId: '11111111-1111-4111-8111-111111111111',
  workspaceId: '22222222-2222-4222-8222-222222222222',
  userId: '33333333-3333-4333-8333-333333333333',
  sessionId: '44444444-4444-4444-8444-444444444444',
  timezone: 'Europe/London',
};
const live = () => new AbortController().signal;

function make(held: (flag: string) => boolean = () => true) {
  const built = buildRegistry();
  const contexts: unknown[] = [];
  const tenant = { runInTenantContext: jest.fn(async (ctx: unknown, fn: (m: unknown) => Promise<unknown>, opts?: unknown) => (contexts.push({ ctx, opts }), fn({}))) };
  const permissions = { userHasPermissionTx: jest.fn(async (_m: unknown, _c: unknown, flag: string) => held(flag)) };
  const factory = new LogicFunctionReadPortFactory(built.registry, new LogicFunctionPermissionService({} as never, tenant as never, permissions as never));
  return { factory, permissions, contexts, svc: built.svc };
}

describe('LogicFunctionReadPortFactory (the runner ReadPort: permitted read-only lookups only)', () => {
  it('every reviewed lookup is a real built-in READ tool, declares only its output keys, and offers no payroll lookup', () => {
    const { registry } = buildRegistry();
    for (const spec of LOGIC_FUNCTION_LOOKUPS) {
      const tool = registry.readLookup(spec.name);
      expect(tool).toBeDefined();
      for (const f of spec.fields) expect(tool!.outputKeys).toContain(f);
      if (spec.rows) expect(spec.fields).toContain(spec.rows);
      expect(tool!.permission).not.toBe(PermissionFlag.PAYROLL_VIEW);
    }
    expect(LOGIC_FUNCTION_LOOKUP_BY_NAME.has('compare_payroll_runs')).toBe(false);
    expect(LOGIC_FUNCTION_LOOKUP_BY_NAME.has('get_timesheet_approval_queue')).toBe(false);
  });

  it('describe re-reads the lookup flag from PostgreSQL in a READ ONLY tenant transaction as the actor, on every call', async () => {
    const { factory, permissions, contexts } = make();
    const port = factory.create(actor, 'find_shifts');
    expect((await port.describe('find_shifts', live()))?.name).toBe('find_shifts');
    expect((await port.describe('find_shifts', live()))?.fields).toContain('venue');
    expect(permissions.userHasPermissionTx).toHaveBeenCalledTimes(2);
    expect(permissions.userHasPermissionTx.mock.calls[0]![2]).toBe(PermissionFlag.SCHEDULE_VIEW);
    expect(contexts[0]).toMatchObject({ ctx: { organisationId: actor.organisationId, userId: actor.userId, workspaceId: actor.workspaceId }, opts: { readOnly: true } });
  });

  it('a lookup flag removed: describe AND read answer not permitted, and the domain service is never called', async () => {
    const { factory, svc } = make((flag) => flag !== PermissionFlag.SCHEDULE_VIEW);
    const port = factory.create(actor, 'find_shifts');
    expect(await port.describe('find_shifts', live())).toBeNull();
    expect(await port.read('find_shifts', { date: 'today' }, live())).toEqual({ ok: false, reason: 'not_permitted' });
    expect(svc.calls).toEqual([]);
  });

  it('revocation between two reads applies on the next read (nothing cached)', async () => {
    let allowed = true;
    const { factory } = make(() => allowed);
    const port = factory.create(actor, 'find_shifts');
    expect((await port.read('find_shifts', { date: 'today' }, live())).ok).toBe(true);
    allowed = false;
    expect(await port.read('find_shifts', { date: 'today' }, live())).toEqual({ ok: false, reason: 'not_permitted' });
  });

  it('unknown, write, payroll and not-the-program\'s-lookup names are the SAME not permitted', async () => {
    const { factory } = make();
    const port = factory.create(actor, 'find_shifts');
    for (const name of ['nope_tool', 'create_draft_shift', 'compare_payroll_runs', 'list_unfilled_shifts']) {
      expect(await port.describe(name, live())).toBeNull();
      expect(await port.read(name, {}, live())).toEqual({ ok: false, reason: 'not_permitted' });
    }
    // A program that names no lookup reads nothing.
    expect(await factory.create(actor, null).describe('find_shifts', live())).toBeNull();
  });

  it('field-level filtering: only declared fields reach the function, even if the tool returned more', () => {
    const spec = LOGIC_FUNCTION_LOOKUP_BY_NAME.get('find_shifts')!;
    const { registry } = buildRegistry();
    const out = shapeResult(spec, registry.readLookup('find_shifts')!.outputKeys, { total: 1, internalCount: 3, shifts: [{ shiftId: '3f2a1234-1234-4123-8123-123456789012', venue: 'Riverside', hidden: 'y' }] }, null) as Record<string, unknown>;
    expect(out).toEqual({ total: 1, shifts: [{ shiftId: '3f2a1234-1234-4123-8123-123456789012', venue: 'Riverside' }] });
  });

  it('a field the lookup does not declare is never returned even if the tool allowlists it', () => {
    const spec = { ...LOGIC_FUNCTION_LOOKUP_BY_NAME.get('find_shifts')!, fields: ['total'] };
    expect(shapeResult(spec, ['total', 'shifts'], { total: 2, shifts: [{ venue: 'a' }] }, null)).toEqual({ total: 2 });
  });

  it('a denylisted key in a lookup result refuses the whole result (defence in depth), and text values are masked', () => {
    const spec = LOGIC_FUNCTION_LOOKUP_BY_NAME.get('find_shifts')!;
    expect(() => shapeResult(spec, [...spec.fields, 'email'], { shifts: [{ email: 'a@example.test' }] }, null)).toThrow();
    const masked = shapeResult(spec, spec.fields, { shifts: [{ venue: 'Ring 07700 900123 <script>' }] }, null) as { shifts: Array<{ venue: string }> };
    expect(masked.shifts[0]!.venue).not.toMatch(/07700|</);
  });

  it('a real read: the date filter becomes the tool\'s organisation-local range, the name filter is applied in memory', async () => {
    const { factory, svc } = make();
    const out = await factory.create(actor, 'find_shifts').read('find_shifts', { date: '2026-10-26', name: 'river', limit: 5 }, live());
    expect(out.ok).toBe(true);
    expect(svc.calls).toEqual(['assistantFindShifts']);
    const data = (out as { data: { shifts: Array<{ venue: string }>; range: unknown } }).data;
    expect(data.range).toEqual({ from: '2026-10-26', to: '2026-10-26' });
    expect(data.shifts.every((s) => s.venue === 'Riverside Hotel')).toBe(true);
    const none = await factory.create(actor, 'find_shifts').read('find_shifts', { date: '2026-10-26', name: 'harbour' }, live());
    expect((none as { data: { shifts: unknown[] } }).data.shifts).toEqual([]);
  });

  it('with a name filter the tool is asked for the maximum rows and the limit applies AFTER filtering', () => {
    const spec = LOGIC_FUNCTION_LOOKUP_BY_NAME.get('find_shifts')!;
    const built = buildToolInput(spec, { date: '2026-10-26', name: 'River', limit: 2 }, 'Europe/London', 31);
    expect(built).toMatchObject({ ok: true, input: { limit: 25 }, nameFilter: 'river', rowLimit: 2 });
    expect(buildToolInput(spec, { date: '2026-10-26', limit: 2 }, 'Europe/London', 31)).toMatchObject({ ok: true, input: { limit: 2 }, rowLimit: 2 });
    const rows = [{ venue: 'Harbour' }, { venue: 'Harbour' }, { venue: 'Riverside' }, { venue: 'Riverside' }, { venue: 'Riverside' }];
    const out = shapeResult(spec, spec.fields, { shifts: rows }, 'river', 2) as { shifts: Array<{ venue: string }> };
    expect(out.shifts).toEqual([{ venue: 'Riverside' }, { venue: 'Riverside' }]);
  });

  it('a domain refusal (layer 2 ForbiddenException) is not permitted; any other domain error is failed with no text', async () => {
    const { factory, svc } = make();
    svc.schedulingAssistant.assistantFindShifts = (async () => { throw new ForbiddenException('Permission required.'); }) as never;
    expect(await factory.create(actor, 'find_shifts').read('find_shifts', {}, live())).toEqual({ ok: false, reason: 'not_permitted' });
    svc.schedulingAssistant.assistantFindShifts = (async () => { throw new Error('relation "secret" for Jamie Taylor'); }) as never;
    expect(await factory.create(actor, 'find_shifts').read('find_shifts', {}, live())).toEqual({ ok: false, reason: 'failed' });
  });

  it('an aborted signal (timeout / cancel) reads nothing', async () => {
    const { factory, svc } = make();
    const c = new AbortController();
    c.abort();
    expect((await factory.create(actor, 'find_shifts').read('find_shifts', {}, c.signal)).ok).toBe(false);
    expect(svc.calls).toEqual([]);
  });

  it('a read aborted mid-query answers at once but stays in flight until the domain read itself settles', async () => {
    const { factory, svc } = make();
    let settle!: (v: unknown) => void;
    svc.schedulingAssistant.assistantFindShifts = (() => new Promise((resolve) => (settle = resolve))) as never;
    const inflight = new LogicFunctionInflightReads();
    const c = new AbortController();
    const pending = factory.create(actor, 'find_shifts', inflight).read('find_shifts', {}, c.signal);
    while (!settle) await new Promise((r) => setImmediate(r));
    c.abort();
    expect(await pending).toEqual({ ok: false, reason: 'failed' });
    expect(inflight.size).toBe(1);
    let drained = false;
    void inflight.settled().then(() => (drained = true));
    await new Promise((r) => setImmediate(r));
    expect(drained).toBe(false);
    settle({ shifts: [] });
    await new Promise((r) => setImmediate(r));
    expect(inflight.size).toBe(0);
    expect(drained).toBe(true);
  });

  describe('buildToolInput (arguments are untrusted)', () => {
    const shifts = LOGIC_FUNCTION_LOOKUP_BY_NAME.get('find_shifts')!;
    const fill = LOGIC_FUNCTION_LOOKUP_BY_NAME.get('get_fill_rate')!;
    it.each<[string, Record<string, string | number | boolean>]>([
      ['an unknown key', { date: 'today', venueId: 'x' }],
      ['an organisationId', { organisationId: 'x' }],
      ['date AND a range', { date: 'today', from: '2026-10-01', to: '2026-10-02' }],
      ['a non-date', { date: 'yesterday' }],
      ['an impossible date', { date: '2026-02-31' }],
      ['a range past 31 days', { from: '2026-01-01', to: '2026-03-01' }],
      ['a reversed range', { from: '2026-02-02', to: '2026-02-01' }],
      ['a limit of 0', { limit: 0 }],
      ['a limit over 25', { limit: 26 }],
      ['a fractional limit', { limit: 2.5 }],
      ['an 81-character name', { name: 'x'.repeat(81) }],
    ])('refuses %s', (_l, args) => {
      expect(buildToolInput(shifts, args, 'Europe/London', 31).ok).toBe(false);
    });
    it('refuses a name or a limit on a lookup that takes none', () => {
      expect(buildToolInput(fill, { name: 'River' }, 'Europe/London', 62).ok).toBe(false);
      expect(buildToolInput(fill, { limit: 5 }, 'Europe/London', 62).ok).toBe(false);
    });
    it('no date means today (organisation-local); tomorrow is the next local day', () => {
      const today = buildToolInput(shifts, {}, 'Europe/London', 31) as unknown as { ok: true; input: { from: string; to: string } };
      expect(today.input.from).toBe(today.input.to);
      const tomorrow = buildToolInput(shifts, { date: 'tomorrow' }, 'Europe/London', 31) as unknown as { ok: true; input: { from: string } };
      expect(tomorrow.input.from > today.input.from).toBe(true);
    });
  });
});
