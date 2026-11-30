import { defineContrastRouteSpec } from '../support/contrast-route-spec';

/** Employer workspace: new-posting form (the widest form in the module). */
defineContrastRouteSpec({
  route: '/dashboard/employer/jobs/new',
  role: 'EMPLOYER',
  label: 'employer new job posting',
  content: { selector: 'text=Job title' },
});
