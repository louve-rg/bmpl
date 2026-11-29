import { defineContrastRouteSpec } from '../support/contrast-route-spec';

/**
 * /companies with a search that matches nothing: the EmptyState and the
 * Clear-filters link, which the populated directory never shows.
 */
defineContrastRouteSpec({ route: '/companies?q=zz-no-such-employer', label: 'Belize Connect employer directory, no match (guest)' });
