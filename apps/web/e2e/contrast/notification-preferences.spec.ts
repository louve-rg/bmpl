import { defineContrastRouteSpec } from '../support/contrast-route-spec';

/**
 * MDF-1756. The 2026-10-21 near-invisible report named this page's category
 * labels (15 of them, `text-belize-navy`, measured 1.03:1) and
 * MyBookings' route name. The class was replaced with `--bmpl-text` in the
 * near-invisible batch, but no contrast spec has ever covered this route, so
 * nothing has re-measured it in real pixels since. This is that measurement.
 *
 * The content selector is the category-name span itself (the exact node that
 * measured 1.03:1), so an empty or loading page cannot pass this.
 */
defineContrastRouteSpec({
  route: '/dashboard/notifications/preferences',
  role: 'CUSTOMER',
  label: 'notification preferences, category labels (MDF-1756)',
  content: { selector: 'ul li span.font-semibold', min: 5 },
});
