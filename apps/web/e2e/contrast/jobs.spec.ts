import { defineContrastRouteSpec } from '../support/contrast-route-spec';

/**
 * Belize Connect public job discovery (WEB-CONTRAST-SWEEP, god, 2026-11-29): the
 * highest-traffic Belize Connect surface, and the one where the data-theme=light
 * / hardcoded-dark-text class was first met. Guest page on the light public
 * shell; with no job rows seeded it measures the hero, the full filter form and
 * the empty state. See e2e/support/contrast-route-spec.ts.
 */
defineContrastRouteSpec({ route: '/jobs', label: 'Belize Connect job search (guest)' });
