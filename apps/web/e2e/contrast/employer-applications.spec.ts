import { defineContrastRouteSpec } from '../support/contrast-route-spec';
import { belizeConnectFixture } from '../support/belize-connect-fixtures';

/** Employer workspace: applicants list with its filters. The fixture applies so a row renders. */
defineContrastRouteSpec({
  route: '/dashboard/employer/applications',
  role: 'EMPLOYER',
  label: 'employer applicants list',
  fixture: belizeConnectFixture,
  content: { selector: 'a[href^="/dashboard/employer/applications/"]' },
});
