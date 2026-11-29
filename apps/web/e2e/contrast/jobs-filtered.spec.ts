import { defineContrastRouteSpec } from '../support/contrast-route-spec';

/**
 * /jobs with five filters applied: adds the removable applied-filter chips and
 * the 'remove a filter' empty state to what jobs.spec.ts measures. The query
 * is part of the ratchet key on purpose so it is a separate route entry.
 */
defineContrastRouteSpec({
  route: '/jobs?educationLevel=SECONDARY&city=zz-no-such-town&salaryMax=3000&postedWithinDays=7&closingSoon=true',
  label: 'Belize Connect job search, filters applied (guest)',
});
