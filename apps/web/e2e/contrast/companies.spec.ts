import { defineContrastRouteSpec } from '../support/contrast-route-spec';

/**
 * Public employer directory. NOTE the surface: /companies has no layout.tsx and
 * is NOT inside the dashboard glass shell the other Employers-nav destinations
 * share (a public page cannot join a login-redirecting shell), so it renders on
 * the light public surface; a contrast assumption made for the dashboard does
 * not carry over, which is why it is measured on its own.
 */
defineContrastRouteSpec({ route: '/companies', label: 'Belize Connect employer directory (guest)' });
