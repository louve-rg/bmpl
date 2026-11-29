import { defineContrastRouteSpec } from '../support/contrast-route-spec';
import { belizeConnectFixture } from '../support/belize-connect-fixtures';

/**
 * Employer job edit FORM: the editable view (every field, skills, benefits) only
 * renders for a DRAFT, so it is measured on a second, unsubmitted fixture job.
 * Route key carries '(draft)' so it is its own ratchet entry.
 */
defineContrastRouteSpec({
  route: '/dashboard/employer/jobs/[id] (draft form)',
  role: 'EMPLOYER',
  label: 'employer job edit form (draft)',
  url: async () => { const f = await belizeConnectFixture(); return f ? `/dashboard/employer/jobs/${f.draftJobId}` : null; },
  content: { selector: 'text=Job title' },
});
