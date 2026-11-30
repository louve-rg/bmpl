import { defineContrastRouteSpec } from '../support/contrast-route-spec';
import { belizeConnectFixture } from '../support/belize-connect-fixtures';

/** Job-seeker's own application detail (status history, cover letter), glass shell. */
defineContrastRouteSpec({
  route: '/dashboard/jobs/applications/[id]',
  role: 'JOB_SEEKER',
  label: 'job-seeker application detail',
  url: async () => { const f = await belizeConnectFixture(); return f ? `/dashboard/jobs/applications/${f.applicationId}` : null; },
  content: { selector: 'text=Status history' },
});
