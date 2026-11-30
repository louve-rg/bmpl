/**
 * Terms and Privacy pages are a CONTAINER, not a contract. The owner has authorised the pages to exist
 * (registration links to them) but has not approved any legal text, so every section body below is one
 * neutral placeholder sentence. Do not draft terms, liability, retention, governing-law or dispute
 * wording here: wording lands only when the owner supplies it.
 *
 * Removing the placeholder notice later is a single edit: delete LEGAL_PLACEHOLDER_NOTICE and its use in
 * components/legal/LegalPage.tsx.
 */
export const LEGAL_PLACEHOLDER_NOTICE =
  'This page is a placeholder pending owner approval. It is not a binding agreement and does not set out any terms or policy.';

/** When this placeholder STRUCTURE was written. Never label it "Last updated": that is the effective date of a policy in force, and there is none. */
export const LEGAL_PLACEHOLDER_CREATED = '2026-11-30';

export const LEGAL_SECTION_PLACEHOLDER = 'This section is a placeholder. Its content is pending owner approval.';

export interface LegalSection {
  id: string;
  heading: string;
}

export const TERMS_SECTIONS: LegalSection[] = [
  { id: 'acceptance', heading: 'Acceptance of these terms' },
  { id: 'accounts', heading: 'Accounts and roles' },
  { id: 'using-the-platform', heading: 'Using the platform' },
  { id: 'content', heading: 'Content you submit' },
  { id: 'termination', heading: 'Suspension and termination' },
  { id: 'changes', heading: 'Changes to these terms' },
  { id: 'contact', heading: 'Contact' },
];

export const PRIVACY_SECTIONS: LegalSection[] = [
  { id: 'information-we-collect', heading: 'Information we collect' },
  { id: 'how-we-use-it', heading: 'How we use information' },
  { id: 'sharing', heading: 'Who information is shared with' },
  { id: 'retention', heading: 'How long information is kept' },
  { id: 'your-choices', heading: 'Your choices' },
  { id: 'security', heading: 'Security' },
  { id: 'changes', heading: 'Changes to this policy' },
  { id: 'contact', heading: 'Contact' },
];
