import type { LegalDocument } from './types';

/**
 * The Terms of Service text. `null` until the owner supplies the approved wording: the page then shows only a neutral
 * "This page is being prepared." notice and no date. Do not write or paraphrase legal text here; paste the owner's text
 * as `{ lastUpdated: 'YYYY-MM-DD', sections: [{ heading, paragraphs, items? }] }`.
 */
export const termsContent: LegalDocument | null = null;
