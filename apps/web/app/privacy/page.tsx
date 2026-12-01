import { LegalPage } from '../../components/legal/LegalPage';
import { PRIVACY_SECTIONS } from '../../lib/legal-placeholder';

export const metadata = { title: 'Privacy · Belize Marketplace & Logistics' };

export default function PrivacyPage() {
  return <LegalPage title="Privacy Policy" sections={PRIVACY_SECTIONS} />;
}
