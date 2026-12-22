import { IsDateString, IsIn, IsOptional, IsString, Matches, MaxLength } from 'class-validator';

import { KeysetPaginationDto } from '../../../engine/dto/pagination.dto';
import { CALENDAR_DAY_PATTERN } from '../utils/utc-day-range';

/**
 * `status` is a small, closed set of *view* filters, not raw `ShiftStatus`
 * values passed through — "approved" spans several real statuses (open,
 * offered, partially_filled, ...), so this can never be a plain `@IsIn
 * (Object.values(ShiftStatus))` the way `ListShiftsDto.status` is. See
 * `SchedulingService.listVenueOffers`'s own mapping.
 */
export const VENUE_OFFER_VIEW_STATUSES = ['pending', 'approved', 'declined'] as const;

/** Offset (`page`) or keyset (`cursor`, Phase C1) paging; see `SchedulingService`. */
export class ListVenueOffersDto extends KeysetPaginationDto {
  @IsOptional()
  @IsIn(VENUE_OFFER_VIEW_STATUSES)
  status?: (typeof VENUE_OFFER_VIEW_STATUSES)[number];

  @IsOptional()
  @IsString()
  @MaxLength(200)
  q?: string;

  /**
   * BUG-006: the shift-date filter is applied by the server (the web Offers page used to apply it in the browser, to the
   * first page only). Inclusive UTC calendar days (`YYYY-MM-DD` only) on `shift.starts_at`: the same day basis as
   * `GET /offers`' `shiftDateFrom/To` and as the browser filter it replaces. Absent = no bound, so a caller that sends
   * neither (Venue Offers, Up Next) gets exactly the list it got before. The service re-checks both (`utcDayRange`).
   */
  @IsOptional()
  @Matches(CALENDAR_DAY_PATTERN)
  @IsDateString({ strict: true })
  shiftDateFrom?: string;

  @IsOptional()
  @Matches(CALENDAR_DAY_PATTERN)
  @IsDateString({ strict: true })
  shiftDateTo?: string;
}
