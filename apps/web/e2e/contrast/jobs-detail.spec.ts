import { defineContrastRouteSpec } from '../support/contrast-route-spec';
import { belizeConnectFixture } from '../support/belize-connect-fixtures';

/**
 * Public job detail page (guest), built from an API-created, admin-approved
 * synthetic listing (see support/belize-connect-fixtures.ts). Route key is the
 * template, not the generated slug, so it is stable across runs.
 */
defineContrastRouteSpec({
  route: '/jobs/[slug]',
  label: 'Belize Connect job detail (guest)',
  url: async () => { const f = await belizeConnectFixture(); return f ? `/jobs/${f.slug}` : null; },
  content: { selector: 'text=Contrast fixture job' },
});
