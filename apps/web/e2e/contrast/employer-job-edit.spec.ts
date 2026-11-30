import { defineContrastRouteSpec } from '../support/contrast-route-spec';
import { belizeConnectFixture } from '../support/belize-connect-fixtures';

/** Employer job edit page (published listing): the form plus screening-question manager. */
defineContrastRouteSpec({
  route: '/dashboard/employer/jobs/[id]',
  role: 'EMPLOYER',
  label: 'employer job edit',
  url: async () => { const f = await belizeConnectFixture(); return f ? `/dashboard/employer/jobs/${f.jobId}` : null; },
  content: { selector: 'text=View public' },
});
