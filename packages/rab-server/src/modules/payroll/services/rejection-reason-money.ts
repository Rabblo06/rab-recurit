import { BadRequestException } from '@nestjs/common';

/**
 * Owner answer to #338 (2026-12-12): pay figures stay out of the free-text payroll rejection reason. The reason is shown
 * in-app to the finalising manager and kept on the record and in the audit log; figures belong on the record itself. A
 * reason carrying a money figure is REFUSED (400, nothing written) so the person rewrites it, never silently stripped.
 *
 * "Money figure" (each rule is pinned, both ways, by rejection-reason-money.spec.ts):
 *  1. a number next to a currency symbol or code: £12, 12£, $5, €5, GBP 40, 40 GBP;
 *  2. a number followed by a money unit: 1250p, 40 pence, 12 pounds, 40 quid, 12ph, 12/hr, 12 p/h, 12 per hour, 12 an hour;
 *  3. a number written in words followed by a money word: "twelve pounds";
 *  4. a number with exactly two decimal places: 12.50 — unless it is part of a dotted date (12.12.2026) or is followed by a
 *     time or duration unit (9.30am, 7.50 hours). A bare 9.30 is refused: it cannot be told apart from £9.30, so the person
 *     writes the time as 09:30 or 9.30am;
 *  5. a number with thousands separators: 1,250 or 12,000.
 * Plain integers (shift counts, 2 breaks, 1250 without a unit), one-decimal durations (7.5 hours), times with a colon
 * (14:30) and dates (12/12/2026, 2026-12-12, 12.12.2026) are accepted.
 */
const NUM = String.raw`\d[\d,]*(?:\.\d+)?`;
const NUMBER_WORD =
  String.raw`(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|million)`;
const MONEY_WORD = String.raw`(?:pounds?|quid|pence|penny|pennies|sterling|dollars?|euros?)`;
const TIME_OR_DURATION_UNIT = String.raw`(?:a\.?m\b\.?|p\.?m\b\.?|h\b|hrs?\b|hours?\b|mins?\b|minutes?\b)`;

const MONEY_FIGURE_PATTERNS: readonly RegExp[] = [
  // 1. currency symbol or code next to a number (either side), or before a number in words.
  new RegExp(String.raw`[£$€￡＄]\s*(?:${NUM}|${NUMBER_WORD}\b)`, 'iu'),
  new RegExp(String.raw`(?<![\w.,])${NUM}\s*[£$€￡＄]`, 'iu'),
  new RegExp(String.raw`\b(?:GBP|USD|EUR)\s*${NUM}`, 'iu'),
  new RegExp(String.raw`(?<![\w.,])${NUM}\s*(?:GBP|USD|EUR)\b`, 'iu'),
  // 2. a number followed by a money unit: per-hour forms first (so "12 p/h" is named whole), then `p` (not `p.m.`/`pm`, a
  //    time), `ph` and the money words.
  new RegExp(String.raw`(?<![\w.])${NUM}\s*(?:\/\s*h(?:r|our)?s?\b|p\s*\/\s*h\b|per\s+hour\b|an\s+hour\b)`, 'iu'),
  new RegExp(String.raw`(?<![\w.])${NUM}\s*(?:p(?!\.?\s*m\b)|ph|${MONEY_WORD})\b`, 'iu'),
  // 3. a number in words followed by a money word.
  new RegExp(String.raw`\b${NUMBER_WORD}\s+${MONEY_WORD}\b`, 'iu'),
  // 4. exactly two decimal places, not part of a dotted date, not followed by a time or duration unit.
  new RegExp(String.raw`(?<![\d.])\d+\.\d{2}(?![\d])(?!\.\d)(?!\s*${TIME_OR_DURATION_UNIT})`, 'iu'),
  // 5. thousands separators.
  new RegExp(String.raw`(?<![\d.,])\d{1,3}(?:,\d{3})+(?!\d)`, 'u'),
];

/** The first money figure in `text`, or null. */
export function findMoneyFigure(text: string): string | null {
  for (const pattern of MONEY_FIGURE_PATTERNS) {
    const match = pattern.exec(text);
    if (match) return match[0].trim();
  }
  return null;
}

export const REJECTION_REASON_HAS_MONEY_FIGURE = 'REJECTION_REASON_HAS_MONEY_FIGURE';

/** Layer 2 (service): refuse, never strip. Thrown before any statement runs, so nothing is written. */
export function assertRejectionReasonHasNoMoneyFigure(reason: string): void {
  const figure = findMoneyFigure(reason);
  if (figure === null) return;
  throw new BadRequestException({
    statusCode: 400,
    error: 'Bad Request',
    code: REJECTION_REASON_HAS_MONEY_FIGURE,
    message: `Leave pay figures out of the rejection reason ("${figure}" looks like one). Say what needs re-checking instead; the figures stay on the payroll record. Write times as 09:30 or 9.30am.`,
  });
}
