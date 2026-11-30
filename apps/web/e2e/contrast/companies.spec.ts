import { defineContrastRouteSpec } from '../support/contrast-route-spec';
import { belizeConnectFixture } from '../support/belize-connect-fixtures';

/**
 * Public employer directory. /companies has no layout.tsx and is NOT inside the
 * dashboard glass shell (a public page cannot join a login-redirecting shell), so
 * it renders on the light public surface and is measured on its own. The fixture
 * gives the seeded fixture company an open job so a card with an open-job count
 * renders.
 */
defineContrastRouteSpec({
  route: '/companies',
  label: 'Belize Connect employer directory (guest)',
  fixture: belizeConnectFixture,
  content: { selector: 'text=/\\d+ open jobs?/' },
});
