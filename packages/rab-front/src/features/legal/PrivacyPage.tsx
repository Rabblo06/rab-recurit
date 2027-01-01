import LegalPage from './LegalPage';
import { privacyContent } from './content/privacy';

/** `/privacy`: public, works signed out, no API calls. */
export default function PrivacyPage() {
  return <LegalPage title="Privacy Policy" content={privacyContent} />;
}
