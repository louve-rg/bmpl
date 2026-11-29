import { defineContrastRouteSpec } from '../support/contrast-route-spec';

/** Job-seeker workspace: profile editor (dashboard glass shell, UAT job-seeker fixture). A form: the fields must be there. */
defineContrastRouteSpec({
  route: '/dashboard/jobs/profile',
  role: 'JOB_SEEKER',
  label: 'job-seeker profile',
  content: { selector: 'form input, form textarea, form select', min: 3 },
});
