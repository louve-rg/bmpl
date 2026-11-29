import { defineContrastRouteSpec } from '../support/contrast-route-spec';

/**
 * Requirement 7 regression coverage for one of W1's sibling pages
 * (WEB-CONTRAST-SWEEP, god, 2026-11-29): one of the three other pages #936
 * moved into the dashboard's glass shell alongside wallet, fixed in the same
 * PR #966 commit that fixed wallet itself.
 *
 * CORRECTED (god, 2026-11-29, reading PR #973's own Visual job log rather
 * than its green tick): this spec's first version swept whatever `/orders`
 * happened to render with no stated expectation. In CI, the UAT customer
 * fixture has no seeded order, so it measured 8 text nodes at every width --
 * a page title and the real `EmptyState` ("You have no orders yet"), not a
 * single order-row card. Zero failures was an honest result for THAT
 * content, but the original header implied order cards were covered; they
 * were not. Building a real seeded order would mean driving this account
 * through full checkout (address, payment method, wallet settlement) inside
 * a contrast spec -- entangling a real-pixel colour check with unrelated
 * checkout business logic, and the one most likely to make this spec flaky
 * for reasons that have nothing to do with contrast. Chose the explicit
 * empty-state declaration instead (shape (b), not (a)) as the honest,
 * low-risk option; `emptyStateByDesign` below asserts the real EmptyState
 * marker is actually present AND that no real order row rendered, so a
 * future regression that makes the route error instead of rendering it, or
 * that starts showing a real order row unmeasured, is caught either way.
 */
defineContrastRouteSpec({
  route: '/orders (empty state)',
  url: '/orders',
  role: 'CUSTOMER',
  label: 'orders list, empty state (W1 sibling)',
  emptyStateByDesign: { text: 'You have no orders yet', unexpectedContent: 'a[href^="/orders/"]' },
});
