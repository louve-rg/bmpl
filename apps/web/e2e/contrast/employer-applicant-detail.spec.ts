import { defineContrastRouteSpec } from '../support/contrast-route-spec';
import { belizeConnectFixture } from '../support/belize-connect-fixtures';

/**
 * Employer applicant detail: the page whose headings measured 1.03:1 before
 * #967 and which no spec covered (the 'private notes' state is the empty one).
 */
defineContrastRouteSpec({
  route: '/dashboard/employer/applications/[id]',
  role: 'EMPLOYER',
  label: 'employer applicant detail',
  url: async () => { const f = await belizeConnectFixture(); return f ? `/dashboard/employer/applications/${f.applicationId}` : null; },
  content: { selector: 'text=Private notes' },
});
