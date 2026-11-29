import { defineContrastRouteSpec } from '../support/contrast-route-spec';

/** /companies with a search that matches nothing: EmptyState + Clear-filters link. Empty state by design. */
defineContrastRouteSpec({
  route: '/companies?q=zz-no-such-employer (empty state)',
  url: '/companies?q=zz-no-such-employer',
  label: 'Belize Connect employer directory, no match (guest)',
  emptyStateByDesign: { text: 'No employers match your search', unexpectedContent: 'text=/\\d+ open jobs?/' },
});
