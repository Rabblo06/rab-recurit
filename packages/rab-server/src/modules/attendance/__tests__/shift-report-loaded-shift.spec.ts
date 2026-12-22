import { NotFoundException } from '@nestjs/common';

import { AuthContext } from '../../../engine/core-modules/tenant/auth-context.interface';
import { ResourceScope } from '../../../engine/core-modules/resource-scope/resource-scope.service';
import { bindBusinessSchema, unbindBusinessSchema } from '../../../engine/core-modules/tenant/business-tables';
import { Shift } from '../../scheduling/entities/shift.entity';
import { ShiftReportService } from '../services/shift-report.service';

/**
 * Step 9 (security review of PR 9a1): `getReportWithManager(..., { shift })` reuses the Shift row the pipeline already
 * read in the same transaction. The reused row gets exactly the checks a fresh read gets: another organisation's row is
 * a 404, a row outside the caller's scope is a 404, and a row for a different shift id is ignored and the requested id
 * is read again. None of these reads anything else.
 */
const orgA = '11111111-1111-4111-8111-111111111111';
const orgB = '99999999-9999-4999-8999-999999999999';
const ctx = {
  organisationId: orgA,
  workspaceId: '33333333-3333-4333-8333-333333333333',
  userId: '22222222-2222-4222-8222-222222222222',
  role: '',
} as AuthContext;
const shiftX = 'aaaaaaaa-0000-4000-8000-000000000001';
const shiftY = 'aaaaaaaa-0000-4000-8000-000000000002';

function shift(id: string, over: Partial<Shift> = {}): Shift {
  return { id, organisationId: orgA, createdBy: ctx.userId, venueId: 'venue-1', ...over } as Shift;
}

describe('ShiftReportService.getReportWithManager: a reused Shift row gets the same checks as a fresh read', () => {
  const bound: object[] = [];
  afterEach(() => {
    for (const m of bound.splice(0)) unbindBusinessSchema(m as never);
  });

  function setup(scope: ResourceScope, fresh: Shift | null) {
    const manager = {
      findOne: jest.fn(async () => fresh),
      // Anything past the checks: stop there, the test is about the checks.
      query: jest.fn(async () => {
        throw new Error('read past the checks');
      }),
      queryRunner: { isReleased: false, isTransactionActive: true },
    };
    bindBusinessSchema(manager as never, 'core', null);
    bound.push(manager);
    const resourceScope = { resolveTx: jest.fn(async () => scope) };
    const service = new ShiftReportService({} as never, resourceScope as never, {} as never, {} as never, {} as never, {} as never);
    return { manager, service };
  }

  const owner: ResourceScope = { kind: 'owner', ownerUserId: ctx.userId, delegated: false } as ResourceScope;

  it("another organisation's row is a 404 and nothing else is read", async () => {
    const { manager, service } = setup(owner, null);
    await expect(service.getReportWithManager(manager as never, ctx, shiftX, { shift: shift(shiftX, { organisationId: orgB }) })).rejects.toBeInstanceOf(NotFoundException);
    expect(manager.findOne).not.toHaveBeenCalled();
    expect(manager.query).not.toHaveBeenCalled();
  });

  it('a row outside the caller scope is a 404 (another creator; a venue not assigned)', async () => {
    const mine = setup(owner, null);
    await expect(mine.service.getReportWithManager(mine.manager as never, ctx, shiftX, { shift: shift(shiftX, { createdBy: 'someone-else' }) })).rejects.toBeInstanceOf(NotFoundException);
    expect(mine.manager.query).not.toHaveBeenCalled();

    const venues = setup({ kind: 'venue', venueIds: ['venue-2'] } as ResourceScope, null);
    await expect(venues.service.getReportWithManager(venues.manager as never, ctx, shiftX, { shift: shift(shiftX) })).rejects.toBeInstanceOf(NotFoundException);
    expect(venues.manager.query).not.toHaveBeenCalled();
  });

  it('a row for another shift id is ignored: the requested id is read again and checked', async () => {
    const { manager, service } = setup(owner, shift(shiftX, { organisationId: orgB }));
    await expect(service.getReportWithManager(manager as never, ctx, shiftX, { shift: shift(shiftY) })).rejects.toBeInstanceOf(NotFoundException);
    expect(manager.findOne).toHaveBeenCalledWith(Shift, { where: { id: shiftX } });
    expect(manager.query).not.toHaveBeenCalled();
  });

  it('an owned row passes the checks without a second Shift read', async () => {
    const { manager, service } = setup(owner, null);
    await expect(service.getReportWithManager(manager as never, ctx, shiftX, { shift: shift(shiftX) })).rejects.toThrow('read past the checks');
    expect(manager.findOne).not.toHaveBeenCalled();
  });
});
