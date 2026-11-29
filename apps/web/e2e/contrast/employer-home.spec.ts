import { defineContrastRouteSpec } from '../support/contrast-route-spec';

/** Employer workspace home: profile and hiring analytics (seeded employer-with-profile fixture). */
defineContrastRouteSpec({
  route: '/dashboard/employer',
  role: 'EMPLOYER',
  label: 'employer home',
  content: { selector: 'text=Hiring analytics' },
});
