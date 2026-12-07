import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { EntityManager } from 'typeorm';

import { JobRole } from '../../scheduling/entities/job-role.entity';
import { ShiftStaffRole } from '../../scheduling/entities/shift-staff-role.entity';
import { VenueRoleRate } from '../../scheduling/entities/venue-role-rate.entity';
import { PayRateRequiredException } from '../../scheduling/utils/pay-rate-rules';
import { REQUEST_ROLE_UNPRICED } from '../../scheduling/utils/staff-role';
import {
  markShiftRateResolved,
  resolveSeatPayRate,
} from './staff-role-rate-resolution';

/**
 * `resolveSeatPayRate`: the seat rate (architecture §1 A6) under owner decisions 39, 40, 41 and 97, used at confirmation
 * (authoritative snapshot) and at send (estimate). PostgreSQL does the filtering, so this spec pins the queries (resolved-rate
 * marker first, workspace binding, the organisation-local date, latest effective_from first) and what is done with the rows.
 * The real-database behaviour is in staff-role-rate.integration.spec.ts.
 */
function fakeManager(opts: {
  resolved?: boolean;
  day?: string;
  rows?: Array<{ pay_rate_pence: string | number }>;
  /** core.shift_staff_role: the person's own Venue Manager request role (none by default). */
  personRoleId?: string;
  /** The venue role rate PostgreSQL would return for the query built (null = none in force). */
  venueRate?: number | null;
  /** The job role's default rate; omitted = the JobRole lookup finds no row (null). */
  roleDefault?: number;
}) {
  const query = jest.fn(async (sql: string, _params: unknown[]) => {
    if (sql.includes('core.shift_resolved_rate'))
      return [{ resolved: opts.resolved ?? true }];
    if (sql.includes('AT TIME ZONE'))
      return [{ day: opts.day ?? '2026-12-05' }];
    return opts.rows ?? [];
  });
  const findOne = jest.fn(async (entity: unknown) => {
    if (entity === ShiftStaffRole)
      return opts.personRoleId
        ? {
            shiftId: 'shift-1',
            staffProfileId: 'staff-1',
            jobRoleId: opts.personRoleId,
          }
        : null;
    if (entity === JobRole)
      return opts.roleDefault === undefined
        ? null
        : { id: opts.personRoleId, defaultRatePence: opts.roleDefault };
    return null;
  });
  const venueWhere: Array<{ sql: string; params?: Record<string, unknown> }> =
    [];
  const createQueryBuilder = jest.fn((entity: unknown) => {
    expect(entity).toBe(VenueRoleRate);
    const qb = {
      where: (sql: string, p?: Record<string, unknown>) => (
        venueWhere.push({ sql, params: p }),
        qb
      ),
      andWhere: (sql: string, p?: Record<string, unknown>) => (
        venueWhere.push({ sql, params: p }),
        qb
      ),
      orderBy: () => qb,
      getOne: async () =>
        opts.venueRate == null ? null : { payRatePence: opts.venueRate },
    };
    return qb;
  });
  return {
    manager: { query, findOne, createQueryBuilder } as unknown as EntityManager,
    query,
    findOne,
    venueWhere,
  };
}

const params = {
  shiftId: 'shift-1',
  venueId: 'venue-1',
  staffProfileId: 'staff-1',
  jobRoleId: 'role-1',
  startsAt: new Date('2026-12-05T18:00:00.000Z'),
  fallbackPence: 1400,
};

describe('resolveSeatPayRate', () => {
  it('decisions 41 / 97: a shift without the resolved-rate marker (typed rate, or created before the marker existed) keeps its own rate; no staff rate is read', async () => {
    const fake = fakeManager({
      resolved: false,
      rows: [{ pay_rate_pence: '2350' }],
    });
    await expect(resolveSeatPayRate(fake.manager, params)).resolves.toEqual({
      payRatePence: 1400,
      source: 'shift',
    });
    expect(fake.query).toHaveBeenCalledTimes(1);
    const [sql, bound] = fake.query.mock.calls[0]!;
    expect(sql.replace(/\s+/g, ' ')).toContain(
      'm.shift_id = $1 AND m.workspace_id = core.current_workspace() AND m.organisation_id = core.current_org()',
    );
    expect(bound).toEqual(['shift-1']);
  });

  it('a resolved-rate shift: a staff role rate in force wins over the shift rate (venue rate / job role default)', async () => {
    await expect(
      resolveSeatPayRate(
        fakeManager({ rows: [{ pay_rate_pence: '2350' }] }).manager,
        params,
      ),
    ).resolves.toEqual({ payRatePence: 2350, source: 'staff_role_rate' });
  });

  it('a resolved-rate shift with no staff role rate in force → the shift rate, exactly as before', async () => {
    await expect(
      resolveSeatPayRate(fakeManager({}).manager, params),
    ).resolves.toEqual({ payRatePence: 1400, source: 'shift' });
  });

  it('decision 39: a £0 result is refused on every branch (never a £0 seat)', async () => {
    await expect(
      resolveSeatPayRate(fakeManager({ resolved: false }).manager, {
        ...params,
        fallbackPence: 0,
      }),
    ).rejects.toBeInstanceOf(PayRateRequiredException);
    await expect(
      resolveSeatPayRate(fakeManager({}).manager, {
        ...params,
        fallbackPence: 0,
      }),
    ).rejects.toBeInstanceOf(PayRateRequiredException);
    await expect(
      resolveSeatPayRate(
        fakeManager({ rows: [{ pay_rate_pence: 0 }] }).manager,
        params,
      ),
    ).rejects.toBeInstanceOf(PayRateRequiredException);
  });

  it('decision 40: the staff rate query compares the organisation-local date, both ends inclusive, latest effective_from first', async () => {
    const fake = fakeManager({ day: '2026-12-06' });
    await resolveSeatPayRate(fake.manager, {
      ...params,
      startsAt: new Date('2026-12-05T23:30:00.000Z'),
    });
    const [dateSql, dateBound] = fake.query.mock.calls[1]!;
    expect(dateSql).toContain('AT TIME ZONE o.timezone');
    expect(dateBound).toEqual(['2026-12-05T23:30:00.000Z']);
    const [sql, bound] = fake.query.mock.calls[2]!;
    const flat = sql.replace(/\s+/g, ' ');
    expect(flat).toContain('FROM core.staff_role_rate r');
    expect(flat).toContain(
      'r.workspace_id = core.current_workspace() AND r.organisation_id = core.current_org()',
    );
    expect(flat).toContain('r.staff_profile_id = $1 AND r.job_role_id = $2');
    expect(flat).toContain(
      'r.effective_from <= $3::date AND (r.effective_to IS NULL OR r.effective_to >= $3::date)',
    );
    expect(flat).toContain('ORDER BY r.effective_from DESC LIMIT 1');
    expect(bound).toEqual(['staff-1', 'role-1', '2026-12-06']);
  });

  it('an invalid start refuses (fail closed); an unsafe stored amount is refused, never rounded', async () => {
    await expect(
      resolveSeatPayRate(fakeManager({}).manager, {
        ...params,
        startsAt: 'not a date',
      }),
    ).rejects.toThrow('invalid instant');
    await expect(
      resolveSeatPayRate(
        fakeManager({ rows: [{ pay_rate_pence: '9007199254740993' }] }).manager,
        params,
      ),
    ).rejects.toThrow();
  });

  describe('owner decision 98 (a): a per-person Venue Manager request role (rework of #364 onto #349 / #311)', () => {
    it('is priced from ITS role (venue role rate), never the shift rate and never a staff role rate (decision 97), even on a resolved-rate shift', async () => {
      const fake = fakeManager({
        personRoleId: 'role-2',
        venueRate: 1900,
        rows: [{ pay_rate_pence: '2350' }],
      });
      await expect(resolveSeatPayRate(fake.manager, params)).resolves.toEqual({
        payRatePence: 1900,
        source: 'request_role',
        effectiveJobRoleId: 'role-2',
      });
      // Only the organisation-local date was queried: no resolved-rate marker, no core.staff_role_rate read.
      const sqls = fake.query.mock.calls.map(([sql]) => sql as string);
      expect(sqls.some((sql) => sql.includes('core.staff_role_rate'))).toBe(
        false,
      );
      expect(sqls.some((sql) => sql.includes('core.shift_resolved_rate'))).toBe(
        false,
      );
      expect(
        fake.venueWhere.find((w) => w.sql.includes('job_role_id'))?.params,
      ).toEqual({ jobRoleId: 'role-2' });
    });

    it('the per-person role lookup is bound to the session organisation AND workspace in the query (defence in depth)', async () => {
      const fake = fakeManager({ personRoleId: 'role-2', venueRate: 1900 });
      await resolveSeatPayRate(fake.manager, params);
      const [entity, options] = fake.findOne.mock.calls.find(
        ([e]) => e === ShiftStaffRole,
      ) as unknown as [unknown, { where: Record<string, unknown> }];
      expect(entity).toBe(ShiftStaffRole);
      const where = options.where;
      expect(where.shiftId).toBe('shift-1');
      expect(where.staffProfileId).toBe('staff-1');
      const sqlOf = (op: unknown) =>
        (op as { getSql: (alias: string) => string }).getSql('ssr.col');
      expect(sqlOf(where.organisationId)).toBe('ssr.col = core.current_org()');
      expect(sqlOf(where.workspaceId)).toBe(
        'ssr.col = core.current_workspace()',
      );
    });

    it('falls back to the role default when no venue rate is in force', async () => {
      await expect(
        resolveSeatPayRate(
          fakeManager({
            personRoleId: 'role-2',
            venueRate: null,
            roleDefault: 1650,
          }).manager,
          params,
        ),
      ).resolves.toMatchObject({ payRatePence: 1650, source: 'request_role' });
    });

    it('decision 39: a per-person role rate of 0 is refused (409 REQUEST_ROLE_UNPRICED) — venue rate 0, default 0, or no rate at all', async () => {
      for (const opts of [
        { venueRate: 0 },
        { venueRate: null, roleDefault: 0 },
        // No venue rate and the JobRole lookup returns null (row not visible / gone): refused, never £0.
        { venueRate: null },
      ]) {
        await expect(
          resolveSeatPayRate(
            fakeManager({ personRoleId: 'role-2', ...opts }).manager,
            params,
          ),
        ).rejects.toMatchObject({
          status: 409,
          response: expect.objectContaining({ code: REQUEST_ROLE_UNPRICED }),
        });
      }
    });

    it("decision 40: the venue rate window is judged on the seat start's ORGANISATION-LOCAL date, both ends inclusive", async () => {
      // 23:30 UTC on 5 Dec is already 6 Dec in the organisation's zone: the window is compared with '2026-12-06'.
      const fake = fakeManager({
        personRoleId: 'role-2',
        venueRate: 1900,
        day: '2026-12-06',
      });
      await resolveSeatPayRate(fake.manager, {
        ...params,
        startsAt: new Date('2026-12-05T23:30:00.000Z'),
      });
      const [dateSql, dateBound] = fake.query.mock.calls[0]!;
      expect(dateSql).toContain('AT TIME ZONE o.timezone');
      expect(dateBound).toEqual(['2026-12-05T23:30:00.000Z']);
      expect(fake.venueWhere).toEqual(
        expect.arrayContaining([
          {
            sql: 'r.effective_from <= CAST(:day AS date)',
            params: { day: '2026-12-06' },
          },
          {
            sql: '(r.effective_to IS NULL OR r.effective_to >= CAST(:day AS date))',
            params: { day: '2026-12-06' },
          },
        ]),
      );
    });

    it('fails closed without a visible organisation time zone (never a guessed day)', async () => {
      const fake = fakeManager({ personRoleId: 'role-2', venueRate: 1900 });
      fake.query.mockImplementation(async () => []);
      await expect(resolveSeatPayRate(fake.manager, params)).rejects.toThrow(
        'refusing to guess',
      );
    });

    it("a per-person row naming the shift's own role is the shift path (no request-role pricing)", async () => {
      await expect(
        resolveSeatPayRate(
          fakeManager({ personRoleId: 'role-1' }).manager,
          params,
        ),
      ).resolves.toEqual({ payRatePence: 1400, source: 'shift' });
    });
  });

  it('markShiftRateResolved goes through the guarded definer only (never a direct INSERT)', async () => {
    const query = jest.fn(async (..._args: unknown[]) => []);
    await markShiftRateResolved(
      { query } as unknown as EntityManager,
      'shift-9',
    );
    expect(query.mock.calls[0]).toEqual([
      'SELECT core.mark_shift_rate_resolved($1)',
      ['shift-9'],
    ]);
  });

  it('is the single lookup: confirmation and send both call it; the marker is written only by insertNewShiftTx for a resolved rate', () => {
    const offerDir = join(__dirname, '..', '..', 'offer', 'services');
    for (const file of ['apply-offer-confirmation.ts', 'offer.service.ts']) {
      expect(readFileSync(join(offerDir, file), 'utf8')).toMatch(
        /resolveSeatPayRate\(manager, \{\s+shiftId: shift\.id,\s+venueId: shift\.venueId,/,
      );
    }
    expect(
      readFileSync(join(offerDir, 'apply-offer-confirmation.ts'), 'utf8'),
    ).toMatch(/payRateSnapshotPence: seatRate\.payRatePence/);
    const send = readFileSync(join(offerDir, 'offer.service.ts'), 'utf8');
    expect(send).toMatch(/payRateSnapshotPence: seatRate\.payRatePence/);
    expect(send).toMatch(
      /payForMinutes\(seatRate\.payRatePence, workedMinutes\)/,
    );
    const scheduling = readFileSync(
      join(
        __dirname,
        '..',
        '..',
        'scheduling',
        'services',
        'scheduling.service.ts',
      ),
      'utf8',
    );
    expect(scheduling).toMatch(
      /if \(input\.payRatePence === undefined\) \{[\s\S]*?await markShiftRateResolved\(manager, saved\.id\);/,
    );
  });
});
