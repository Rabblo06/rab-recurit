import { Link } from 'react-router-dom';
import { AuthMark } from '../../shared/components/AuthMark';
import type { LegalDocument } from './content/types';
import './legal.css';

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** "2027-01-15" → "15 January 2027" (UTC, so the day never shifts with the reader's time zone). Anything else is shown as written. */
export function formatLegalDate(iso: string): string {
  const match = ISO_DATE.exec(iso);
  if (!match) return iso;
  const date = new Date(
    Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])),
  );
  if (Number.isNaN(date.getTime()) || date.getUTCDate() !== Number(match[3]))
    return iso;
  return new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(date);
}

/**
 * One public legal page (`/terms`, `/privacy`). Static: it renders only what its content module holds, makes no API
 * call and needs no session. With no content yet (`null`) it shows the title and a neutral notice, and no date.
 */
export default function LegalPage({
  title,
  content,
}: {
  title: string;
  content: LegalDocument | null;
}) {
  return (
    <main className="legal-page">
      <div className="legal-page__inner">
        <header className="legal-page__header">
          <AuthMark />
          <Link className="legal-page__back" to="/login">
            Back to sign in
          </Link>
        </header>
        <article aria-labelledby="legal-page-title">
          <h1 id="legal-page-title" className="legal-page__title">
            {title}
          </h1>
          {content ? (
            <>
              <p className="legal-page__updated">
                Last updated{' '}
                <time dateTime={content.lastUpdated}>
                  {formatLegalDate(content.lastUpdated)}
                </time>
              </p>
              {content.sections.map((section, index) => (
                <section
                  key={`${index}-${section.heading}`}
                  className="legal-page__section"
                >
                  <h2>{section.heading}</h2>
                  {section.paragraphs.map((paragraph, p) => (
                    <p key={p}>{paragraph}</p>
                  ))}
                  {section.items && section.items.length > 0 && (
                    <ul>
                      {section.items.map((item, i) => (
                        <li key={i}>{item}</li>
                      ))}
                    </ul>
                  )}
                </section>
              ))}
            </>
          ) : (
            <p role="status" className="legal-page__pending">
              This page is being prepared.
            </p>
          )}
        </article>
      </div>
    </main>
  );
}
