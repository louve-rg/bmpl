import { defineContrastRouteSpec } from '../support/contrast-route-spec';

/**
 * MDF-1756. The other label from the 2026-10-21 near-invisible report: the
 * route name in MyBookings (`text-belize-navy`, 1.03:1, now `--bmpl-text`).
 *
 * No booking is seeded. The browser's own GET /api/passenger/bookings is
 * intercepted and answered from this spec, then the page is reloaded, so the
 * CSS, the surface stack and the computed colours are all real -- which is
 * all contrast measures -- and no shared fixture data is touched. The
 * payload is only a vehicle for pixels; nothing here asserts anything about
 * bookings.
 *
 * NODE COUNT IS ASSERTED, per MDF-1255: `content` requires both route-name
 * <b> nodes to be on the page, so an empty list (or a failed intercept)
 * throws "rendered without its data" instead of passing on chrome alone.
 */
const BOOKINGS = [
  {
    id: 'contrast-b1',
    reference: 'BK-CONTRAST-1',
    status: 'CONFIRMED',
    seats: 2,
    tripId: null,
    tripReference: null,
    tripStatus: null,
    scheduledDepartureAt: '2030-01-15T14:00:00.000Z',
    routeName: 'Contrast sample route',
    from: 'Origin town',
    to: 'Destination town',
    createdAt: '2030-01-01T00:00:00.000Z',
    pickup: null,
    dropoff: null,
  },
  {
    id: 'contrast-b2',
    reference: 'BK-CONTRAST-2',
    status: 'CANCELLED',
    seats: 1,
    tripId: null,
    tripReference: null,
    tripStatus: null,
    scheduledDepartureAt: null,
    routeName: 'Contrast second route',
    from: null,
    to: null,
    cancellationReason: null,
    createdAt: '2030-01-02T00:00:00.000Z',
    pickup: null,
    dropoff: null,
  },
];

defineContrastRouteSpec({
  route: '/dashboard/passenger/bookings',
  role: 'CUSTOMER',
  label: 'my bookings, route names (MDF-1756, intercepted payload)',
  content: { selector: 'ul li b.text-sm', min: 2 },
  prepare: async (page) => {
    await page.route(
      (url) => url.pathname === '/api/passenger/bookings',
      (route) =>
        route.request().method() === 'GET'
          ? route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(BOOKINGS) })
          : route.continue(),
    );
    await page.reload();
  },
});
