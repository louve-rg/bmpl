import { defineContrastRouteSpec } from '../support/contrast-route-spec';
import { belizeConnectFixture } from '../support/belize-connect-fixtures';

/** Employer workspace: job postings table. The fixture creates jobs so rows render. */
defineContrastRouteSpec({
  route: '/dashboard/employer/jobs',
  role: 'EMPLOYER',
  label: 'employer job postings',
  fixture: belizeConnectFixture,
  content: { selector: 'a[href^="/dashboard/employer/jobs/"]:not([href$="/new"])' },
});
