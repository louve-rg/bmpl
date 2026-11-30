import { defineContrastRouteSpec } from '../support/contrast-route-spec';
import { belizeConnectFixture } from '../support/belize-connect-fixtures';

/** Job-seeker workspace: My Applications. The fixture applies so a row renders. */
defineContrastRouteSpec({
  route: '/dashboard/jobs/applications',
  role: 'JOB_SEEKER',
  label: 'job-seeker applications list',
  fixture: belizeConnectFixture,
  content: { selector: 'a[href^="/dashboard/jobs/applications/"]' },
});
