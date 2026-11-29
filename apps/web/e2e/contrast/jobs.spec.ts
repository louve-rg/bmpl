import { defineContrastRouteSpec } from '../support/contrast-route-spec';
import { belizeConnectFixture } from '../support/belize-connect-fixtures';

/**
 * Belize Connect public job discovery (WEB-CONTRAST-SWEEP, god, 2026-11-29): the
 * highest-traffic Belize Connect surface. Guest page; the fixture publishes a
 * synthetic job so the RESULT CARDS render (an empty list measured only the hero
 * and form, which proves nothing about the cards). See e2e/support/contrast-route-spec.ts.
 */
defineContrastRouteSpec({
  route: '/jobs',
  label: 'Belize Connect job search (guest)',
  fixture: belizeConnectFixture,
  content: { selector: 'a[href^="/jobs/contrast-fixture"]' },
});
