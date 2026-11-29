import { defineContrastRouteSpec } from '../support/contrast-route-spec';

/**
 * /jobs with five filters applied: the removable applied-filter chips and the
 * 'remove a filter' empty state. An EMPTY-STATE spec by design (no seeded job
 * matches city 'zz-no-such-town'); the route key says so, so the coverage list
 * cannot over-claim it as a results-list spec.
 */
defineContrastRouteSpec({
  route: '/jobs?educationLevel=SECONDARY&city=zz-no-such-town&salaryMax=3000&postedWithinDays=7&closingSoon=true (empty state)',
  url: '/jobs?educationLevel=SECONDARY&city=zz-no-such-town&salaryMax=3000&postedWithinDays=7&closingSoon=true',
  label: 'Belize Connect job search, filters applied (guest)',
  emptyStateByDesign: { text: 'No jobs match your search', unexpectedContent: 'a[href^="/jobs/"][href*="contrast"]' },
});
