import { BadRequestException } from '@nestjs/common';

import {
  assertRejectionReasonHasNoMoneyFigure,
  findMoneyFigure,
  REJECTION_REASON_HAS_MONEY_FIGURE,
} from './rejection-reason-money';

describe('payroll rejection reason: no pay figures (owner answer to #338, 2026-12-12)', () => {
  // [reason, the figure the refusal names]
  const refused: Array<[string, string]> = [
    // the owner's examples
    ['Rate should be £12.50 not this', '£12.50'],
    ['Should have been 12.50', '12.50'],
    ['Total looks like 1,250 too much', '1,250'],
    ['Paid 1250p instead', '1250p'],
    ['Over by GBP 40', 'GBP 40'],
    // currency symbols and codes, either side, with or without a space
    ['£12 short', '£12'],
    ['£ 12 short', '£ 12'],
    ['12£ short', '12£'],
    ['Charged $5 extra', '$5'],
    ['Charged €5 extra', '€5'],
    ['Charged ￡5 extra', '￡5'],
    ['Over by GBP40', 'GBP40'],
    ['Over by 40 GBP', '40 GBP'],
    ['Over by 40gbp', '40gbp'],
    ['Over by usd 3', 'usd 3'],
    ['£twelve over', '£twelve'],
    // money units after a number
    ['About 40 pence out', '40 pence'],
    ['About 40p out', '40p'],
    ['About 40p.', '40p'],
    ['About 12 pounds out', '12 pounds'],
    ['About 1 pound out', '1 pound'],
    ['40 quid too much', '40 quid'],
    ['Rate is 12ph here', '12ph'],
    ['Rate is 12/hr here', '12/hr'],
    ['Rate is 12 / hour here', '12 / hour'],
    ['Rate is 12 p/h here', '12 p/h'],
    ['Rate is 12 per hour here', '12 per hour'],
    ['Rate is 12 an hour here', '12 an hour'],
    ['Rate 12.5 pounds', '12.5 pounds'],
    // numbers in words with a money word
    ['twelve pounds too much', 'twelve pounds'],
    ['Fifty quid over', 'Fifty quid'],
    // two decimals that are not a date, a time with am/pm, or a duration
    ['Amount 9.99', '9.99'],
    ['Out by 0.50', '0.50'],
    ['Started 9.30 not 9', '9.30'],
    ['12.50.', '12.50'],
    ['12.50 hourly', '12.50'],
    // thousands separators
    ['Payroll shows 12,000', '12,000'],
    ['Payroll shows 1,250,000', '1,250,000'],
  ];

  const accepted: string[] = [
    // dates
    'Worked on 12/12/2026 but shown on 13/12/2026',
    'Shift on 2026-12-12 is duplicated',
    'Shift on 12.12.2026 is duplicated',
    'Shift on 1.2.26 is duplicated',
    'Wrong day: 12 Dec, not 13 Dec',
    // times
    'Clocked out at 14:30, not 16:00',
    'Clocked out at 2pm, not 4pm',
    'Clocked out at 2 pm, not 4 p.m.',
    'Clocked out at 9.30am, not 10.15 a.m.',
    'Clocked out at 9.30pm',
    // durations and counts
    'Worked 7.5 hours, not 9',
    'Worked 7.50 hours, not 9',
    'Worked 7.50h, not 9h',
    'Break of 30 mins missing',
    'Break of 45 minutes missing',
    'Two shifts overlap: 3 shifts in total this week',
    '2 breaks were not recorded',
    'Late by 15 minutes twice',
    '2 people on the same seat',
    'Staff ref 1250 is the wrong person',
    'Seat 3 of 4 was never filled',
    // text with money WORDS but no figure
    'The pay rate on this shift is wrong, please re-check it',
    'Hours disputed by the venue',
    'Check the amount against the rota',
    'Version 1.2 of the rota was used',
  ];

  it.each(refused)('refuses %j (names %j)', (reason, figure) => {
    expect(findMoneyFigure(reason)).toBe(figure);
    let thrown: unknown;
    try {
      assertRejectionReasonHasNoMoneyFigure(reason);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(BadRequestException);
    const body = (thrown as BadRequestException).getResponse() as { code: string; message: string };
    expect(body.code).toBe(REJECTION_REASON_HAS_MONEY_FIGURE);
    expect(body.message).toContain('Leave pay figures out of the rejection reason');
    expect((thrown as BadRequestException).getStatus()).toBe(400);
  });

  it.each(accepted)('accepts %j', (reason) => {
    expect(findMoneyFigure(reason)).toBeNull();
    expect(() => assertRejectionReasonHasNoMoneyFigure(reason)).not.toThrow();
  });
});
