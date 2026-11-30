import { LegalPage } from '../../components/legal/LegalPage';
import { TERMS_SECTIONS } from '../../lib/legal-placeholder';

export const metadata = { title: 'Terms · Belize Marketplace & Logistics' };

export default function TermsPage() {
  return <LegalPage title="Terms" sections={TERMS_SECTIONS} />;
}
