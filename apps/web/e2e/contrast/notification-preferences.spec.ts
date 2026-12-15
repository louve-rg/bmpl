import { defineContrastRouteSpec } from '../support/contrast-route-spec';

/**
 * MDF-1756. The 2026-10-21 near-invisible report named this page's category
 * labels (`text-belize-navy`, measured 1.03:1). The class was replaced with
 * `--bmpl-text` in the near-invisible batch, but no contrast spec has ever
 * covered this route, so nothing has re-measured it in real pixels since.
 * This is that measurement.
 *
 * NODE COUNT IS ASSERTED, per MDF-1255 (three earlier contrast specs passed
 * over routes that rendered empty in CI). The selector is the category-name
 * span itself -- the exact node that measured 1.03:1 -- and `min: 15` is
 * every entry of NOTIFICATION_CATEGORIES (packages/shared/src/notifications.ts).
 * Fewer than fifteen matches throws "rendered without its data" before any
 * measuring happens, and the framework separately fails a sweep that
 * measured zero text nodes. A page that rendered empty cannot pass.
 */
defineContrastRouteSpec({
  route: '/dashboard/notifications/preferences',
  role: 'CUSTOMER',
  label: 'notification preferences, category labels (MDF-1756)',
  content: { selector: 'ul li > span.col-span-2', min: 15 },
});
