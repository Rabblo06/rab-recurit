import LegalPage from './LegalPage';
import { termsContent } from './content/terms';

/** `/terms`: public, works signed out, no API calls. */
export default function TermsPage() {
  return <LegalPage title="Terms of Service" content={termsContent} />;
}
