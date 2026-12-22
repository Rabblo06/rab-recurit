import { BadRequestException, ValidationPipe } from '@nestjs/common';

import { GLOBAL_VALIDATION_PIPE_OPTIONS } from '../../../engine/utils/global-validation-pipe';
import { ListVenueOffersDto } from '../dto/list-venue-offers.dto';
import { utcDayRange } from './utc-day-range';

/** BUG-006: the shift-date filter of `GET /shifts/requests` (inclusive UTC days -> half-open instant bounds). */
describe('utcDayRange', () => {
  it('turns inclusive UTC days into [from midnight, the day after `to` at midnight)', () => {
    expect(utcDayRange('2031-03-01', '2031-03-02')).toEqual({ from: new Date('2031-03-01T00:00:00.000Z'), toExclusive: new Date('2031-03-03T00:00:00.000Z') });
    expect(utcDayRange('2031-12-31', '2031-12-31')).toEqual({ from: new Date('2031-12-31T00:00:00.000Z'), toExclusive: new Date('2032-01-01T00:00:00.000Z') });
    expect(utcDayRange('2032-02-29', '2032-02-29').toExclusive).toEqual(new Date('2032-03-01T00:00:00.000Z'));
  });

  it('either bound may be absent; neither is no filter', () => {
    expect(utcDayRange()).toEqual({ from: undefined, toExclusive: undefined });
    expect(utcDayRange('2031-03-01')).toEqual({ from: new Date('2031-03-01T00:00:00.000Z'), toExclusive: undefined });
    expect(utcDayRange(undefined, '2031-03-01')).toEqual({ from: undefined, toExclusive: new Date('2031-03-02T00:00:00.000Z') });
  });

  it('`from` after `to` is an empty range, not an error', () => {
    const r = utcDayRange('2031-03-05', '2031-03-01');
    expect(r.from!.getTime()).toBeGreaterThan(r.toExclusive!.getTime());
  });

  it.each(['2031-02-30', '2031-02-29', '2031-13-01', '2031-00-10', '2031-3-1', '20310301', '2031-03-01T00:00:00Z', ' 2031-03-01', '', 'garbage', '0000-01-01'])(
    'refuses %p with a 400 (never a database error), as either bound',
    (day) => {
      expect(() => utcDayRange(day)).toThrow(BadRequestException);
      expect(() => utcDayRange(undefined, day)).toThrow(BadRequestException);
    },
  );
});

describe('ListVenueOffersDto through the global validation pipe (whitelist + forbidNonWhitelisted)', () => {
  const pipe = new ValidationPipe({ ...GLOBAL_VALIDATION_PIPE_OPTIONS });
  const validate = (query: Record<string, unknown>) => pipe.transform(query, { type: 'query', metatype: ListVenueOffersDto });

  it('accepts calendar days, paging and the existing filters', async () => {
    await expect(validate({ shiftDateFrom: '2031-03-01', shiftDateTo: '2031-03-02', limit: '50', page: '1', status: 'pending', q: 'x' })).resolves.toMatchObject({ shiftDateFrom: '2031-03-01', shiftDateTo: '2031-03-02', limit: 50, page: 1 });
    await expect(validate({})).resolves.toBeInstanceOf(ListVenueOffersDto);
  });

  it.each([
    { shiftDateFrom: '2031-02-30' },
    { shiftDateTo: '2031-03-01T00:00:00Z' },
    { shiftDateFrom: 'yesterday' },
    { shiftDateFrom: '' },
    { limit: '201' },
    { limit: '0' },
    { organisationId: '00000000-0000-0000-0000-000000000000' },
    { status: 'pending_manager_approval' },
    { shiftDate: '2031-03-01' },
  ])('refuses %p (400)', async (query) => {
    await expect(validate(query)).rejects.toBeInstanceOf(BadRequestException);
  });
});
