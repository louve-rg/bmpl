import { defineContrastRouteSpec } from '../support/contrast-route-spec';

/**
 * Requirement 7 regression coverage for one of W1's sibling pages
 * (WEB-CONTRAST-SWEEP, god, 2026-11-29): one of the three other pages #936
 * moved into the dashboard's glass shell alongside wallet, fixed in the same
 * PR #966 commit that fixed wallet itself.
 *
 * CORRECTED (god, 2026-11-29, reading PR #973's own Visual job log rather
 * than its green tick): this spec's first version swept whatever `/payments`
 * happened to render with no stated expectation. In CI, the UAT customer
 * fixture has no seeded payment, so it measured 12 text nodes at every width
 * -- a page title and the real `EmptyState` ("No payments yet"), not a
 * single payment-row card. Same reasoning as orders.spec.ts's own header for
 * why this stays shape (b) rather than seeding a real payment through
 * checkout: `emptyStateByDesign` below asserts the real EmptyState marker is
 * actually present AND that no real payment row rendered, so a future
 * regression that makes the route error instead of rendering it, or that
 * starts showing a real payment row unmeasured, is caught either way.
 */
defineContrastRouteSpec({
  route: '/payments (empty state)',
  url: '/payments',
  role: 'CUSTOMER',
  label: 'payments list, empty state (W1 sibling)',
  emptyStateByDesign: { text: 'No payments yet', unexpectedContent: 'a[href^="/payments/"]' },
});
