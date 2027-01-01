/**
 * The shape of one in-app legal page (Terms of Service, Privacy Policy). The wording is supplied by the owner and
 * pasted into the page's content module as data; this feature never writes legal text itself.
 */
export interface LegalSection {
  /** The section heading, as the owner wrote it. */
  heading: string;
  /** The section's paragraphs, in order. */
  paragraphs: readonly string[];
  /** An optional bulleted list shown after the paragraphs. */
  items?: readonly string[];
}

export interface LegalDocument {
  /** The "Last updated" date, as an ISO calendar date (YYYY-MM-DD). */
  lastUpdated: string;
  sections: readonly LegalSection[];
}
