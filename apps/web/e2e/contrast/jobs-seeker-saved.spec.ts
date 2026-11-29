import { defineContrastRouteSpec } from '../support/contrast-route-spec';
import { belizeConnectFixture } from '../support/belize-connect-fixtures';

/** Job-seeker workspace: saved jobs. The fixture saves the synthetic job so a row renders. */
defineContrastRouteSpec({
  route: '/dashboard/jobs/saved',
  role: 'JOB_SEEKER',
  label: 'job-seeker saved jobs',
  fixture: belizeConnectFixture,
  content: { selector: 'a[href^="/jobs/contrast-fixture"]' },
});
