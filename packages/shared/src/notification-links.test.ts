import { describe, expect, it } from 'vitest';
import { audienceForRoles, notificationHref } from './notification-links';

describe('notificationHref — driver', () => {
  const asDriver = (data: Record<string, unknown>, category = 'DELIVERY') =>
    notificationHref({ category, data }, 'DRIVER');

  it('opens the job itself, not a list to search', () => {
    expect(asDriver({ deliveryId: 'del_1' })).toBe('/dashboard/driver/jobs/del_1');
  });

  // Was '/dashboard/driver/profile?section=vehicle', which had no page behind it —
  // a driver clicking "Vehicle approved" landed on a 404. Vehicles now have their
  // own route, so the target is a page that exists.
  it('sends a vehicle decision to the vehicle profile', () => {
    expect(notificationHref({ category: 'ACCOUNT', data: { vehicleId: 'v1' } }, 'DRIVER')).toBe(
      '/dashboard/driver/vehicles',
    );
  });

  it('falls back to the driver profile for other account events', () => {
    expect(notificationHref({ category: 'ACCOUNT', data: {} }, 'DRIVER')).toBe('/dashboard/driver/profile');
  });

  it('opens the earnings ledger for a credited earning', () => {
    expect(asDriver({ earningId: 'e1' })).toBe('/dashboard/driver/earnings');
    expect(notificationHref({ category: 'PAYMENT', data: {} }, 'DRIVER')).toBe('/dashboard/driver/earnings');
  });

  it('opens Application & Documents for a driver application decision', () => {
    expect(
      notificationHref({ category: 'ROLE_APPLICATION', data: { roleCode: 'DELIVERY_DRIVER', applicationId: 'a1' } }, 'DRIVER'),
    ).toBe('/dashboard/driver/documents');
  });

  it('prefers the delivery over anything else in the same payload', () => {
    expect(asDriver({ deliveryId: 'd1', earningId: 'e1', vehicleId: 'v1' })).toBe('/dashboard/driver/jobs/d1');
  });
});

describe('notificationHref — customer', () => {
  it('opens order tracking, which is what the question really is', () => {
    expect(notificationHref({ category: 'DELIVERY', data: { orderId: 'o1' } })).toBe('/orders/o1');
  });

  it('falls back to a delivery-filtered order list when only a delivery is known', () => {
    expect(notificationHref({ category: 'DELIVERY', data: { deliveryId: 'd1' } })).toBe(
      '/orders?delivery=d1',
    );
  });
});

describe('notificationHref — vendor', () => {
  it('opens the vendor order', () => {
    expect(notificationHref({ data: { vendorOrderId: 'vo1' } }, 'VENDOR')).toBe('/dashboard/orders/vo1');
  });
});

describe('notificationHref — employer (Belize Connect)', () => {
  it('opens the application', () => {
    expect(notificationHref({ category: 'JOB', data: { applicationId: 'a1', jobId: 'j1' } }, 'EMPLOYER')).toBe(
      '/dashboard/employer/applications/a1',
    );
  });

  it('falls back to the job listing when there is no applicant in the payload', () => {
    expect(notificationHref({ category: 'JOB', data: { jobId: 'j1' } }, 'EMPLOYER')).toBe('/dashboard/employer/jobs/j1');
  });

  it('opens the employer home for an account-status event, which has no entity id at all', () => {
    expect(notificationHref({ category: 'ACCOUNT', data: { employerProfileId: 'e1' } }, 'EMPLOYER')).toBe('/dashboard/employer');
  });
});

describe('notificationHref — real estate agent', () => {
  it('sends an assignment invite to the assignments list, never the listing itself', () => {
    // PropertyService only grants an agent access to a listing once their
    // assignment is ACCEPTED -- the invite notification fires while it is
    // still PENDING, so the listing link in the same payload would 404.
    expect(
      notificationHref({ category: 'PROPERTY', event: 'PROPERTY_ASSIGNMENT_INVITED', data: { listingId: 'l1', assignmentId: 'as1' } }, 'AGENT'),
    ).toBe('/dashboard/real-estate-agent/assignments');
  });

  it('opens the enquiry thread', () => {
    expect(notificationHref({ category: 'PROPERTY', data: { enquiryId: 'enq1', listingId: 'l1' } }, 'AGENT')).toBe(
      '/dashboard/real-estate-agent/enquiries/enq1',
    );
  });

  it('opens the viewings list, not the listing, when a viewing is what the notification is about', () => {
    expect(notificationHref({ category: 'PROPERTY', data: { viewingId: 'v1', listingId: 'l1' } }, 'AGENT')).toBe(
      '/dashboard/real-estate-agent/viewings',
    );
  });

  it('opens the listing itself once there is nothing more specific', () => {
    expect(notificationHref({ category: 'PROPERTY', event: 'PROPERTY_ASSIGNMENT_ACCEPTED', data: { listingId: 'l1' } }, 'AGENT')).toBe(
      '/dashboard/real-estate-agent/listings/l1',
    );
  });

  it('opens the agent profile for an account-status event', () => {
    expect(notificationHref({ category: 'ACCOUNT', data: { agentProfileId: 'ag1' } }, 'AGENT')).toBe('/dashboard/real-estate-agent/profile');
  });
});

describe('notificationHref — property owner', () => {
  it('opens the enquiry thread', () => {
    expect(notificationHref({ category: 'PROPERTY', data: { enquiryId: 'enq1', listingId: 'l1' } }, 'OWNER')).toBe(
      '/dashboard/property-owner/enquiries/enq1',
    );
  });

  it('opens the owner’s own listing once an agent has accepted managing it', () => {
    expect(notificationHref({ category: 'PROPERTY', event: 'PROPERTY_ASSIGNMENT_ACCEPTED', data: { listingId: 'l1', assignmentId: 'as1' } }, 'OWNER')).toBe(
      '/dashboard/property-owner/listings/l1',
    );
  });

  it('sends an agent whose assignment was ended to their assignments page, not to a listing they can no longer open', () => {
    expect(notificationHref({ category: 'PROPERTY', event: 'PROPERTY_ASSIGNMENT_ENDED', data: { listingId: 'l1', assignmentId: 'as1' } }, 'AGENT')).toBe('/dashboard/real-estate-agent/assignments');
  });

  it('opens the owner profile for an account-status event', () => {
    expect(notificationHref({ category: 'ACCOUNT', data: { propertyOwnerProfileId: 'o1' } }, 'OWNER')).toBe('/dashboard/property-owner/profile');
  });
});

describe('notificationHref — the customer side of Belize Connect and Real Estate', () => {
  // job-seeker and property-seeker routes are gated on the plain CUSTOMER
  // role (apps/api/src/jobs/job-seeker.controller.ts, property-seeker.controller.ts)
  // -- an applicant/enquirer is an ordinary customer here, not a separate role.
  it('opens the applicant’s own application', () => {
    expect(notificationHref({ category: 'JOB', data: { applicationId: 'a1' } })).toBe('/dashboard/jobs/applications/a1');
  });

  it('opens the enquirer’s own enquiry — including the property-reply notification that used to double-fire', () => {
    expect(notificationHref({ category: 'PROPERTY', event: 'MESSAGE_RECEIVED', data: { enquiryId: 'enq1' } })).toBe(
      '/dashboard/properties/enquiries/enq1',
    );
  });

  it('opens the viewings list for the requester side, same as the lister side', () => {
    expect(notificationHref({ category: 'PROPERTY', data: { viewingId: 'v1' } })).toBe('/dashboard/properties/viewings');
  });
});

describe('notificationHref — saved-search alerts (PR #957)', () => {
  it('opens the one listing directly when there is exactly one match', () => {
    expect(
      notificationHref({
        category: 'JOB',
        event: 'SAVED_SEARCH_JOB_MATCH',
        data: { savedSearchId: 's1', kind: 'JOBS', count: 1, listings: [{ slug: 'cook-at-ambergris-grill', title: 'Cook' }] },
      }),
    ).toBe('/jobs/cook-at-ambergris-grill');
    expect(
      notificationHref({
        category: 'PROPERTY',
        event: 'SAVED_SEARCH_PROPERTY_MATCH',
        data: { savedSearchId: 's1', kind: 'PROPERTIES', count: 1, listings: [{ slug: 'two-bed-san-pedro', title: 'Two-bed' }] },
      }),
    ).toBe('/properties/two-bed-san-pedro');
  });

  it('opens the browse page instead of guessing when there is more than one match', () => {
    expect(
      notificationHref({
        category: 'JOB',
        event: 'SAVED_SEARCH_JOB_MATCH',
        data: { savedSearchId: 's1', kind: 'JOBS', count: 3, listings: [{ slug: 'a', title: 'A' }, { slug: 'b', title: 'B' }, { slug: 'c', title: 'C' }] },
      }),
    ).toBe('/jobs');
    expect(
      notificationHref({
        category: 'PROPERTY',
        event: 'SAVED_SEARCH_PROPERTY_MATCH',
        data: { savedSearchId: 's1', kind: 'PROPERTIES', count: 2, listings: [{ slug: 'a', title: 'A' }, { slug: 'b', title: 'B' }] },
      }),
    ).toBe('/properties');
  });

  it('falls back to the browse page if a single match is somehow missing its slug, rather than building a broken link', () => {
    expect(
      notificationHref({ category: 'JOB', event: 'SAVED_SEARCH_JOB_MATCH', data: { kind: 'JOBS', count: 1, listings: [] } }),
    ).toBe('/jobs');
  });
});

describe('notificationHref — no specific target', () => {
  it('returns null rather than dumping the user on a generic dashboard', () => {
    // A broadcast announcement has no entity. Navigating somewhere arbitrary is
    // worse than staying put, so callers treat null as "mark read only".
    expect(notificationHref({ category: 'SYSTEM', data: {} })).toBeNull();
    expect(notificationHref({ category: 'SYSTEM' })).toBeNull();
    expect(notificationHref({ category: 'SYSTEM', data: null })).toBeNull();
  });

  it('ignores non-string ids instead of building a broken URL', () => {
    expect(notificationHref({ data: { orderId: 123 } })).toBeNull();
    expect(notificationHref({ data: { orderId: '' } })).toBeNull();
  });

  it('routes messaging the same way for everyone, to the `c` param the messages page actually reads', () => {
    // WS-E piece 2: this pinned `?conversation=c1` until today -- the page
    // (apps/web/app/dashboard/messages/page.tsx) only ever reads `c`, so a
    // MESSAGE notification's click target reached no code at all.
    const n = { category: 'MESSAGE', data: { conversationId: 'c1' } };
    for (const a of ['CUSTOMER', 'VENDOR', 'DRIVER', 'EMPLOYER', 'AGENT', 'OWNER'] as const) {
      expect(notificationHref(n, a)).toBe('/dashboard/messages?c=c1');
    }
  });
});

describe('audienceForRoles', () => {
  it('prefers the driver view for delivery work — that is the role with an action', () => {
    // The same account is very often a customer AND a driver. A driver told
    // "new offer" needs the job screen; the customer view only watches progress.
    expect(
      audienceForRoles(['CUSTOMER', 'DELIVERY_DRIVER'], {
        category: 'DELIVERY',
        data: { deliveryId: 'd1' },
      }),
    ).toBe('DRIVER');
  });

  it('treats a driver as a customer for their own shopping orders', () => {
    expect(
      audienceForRoles(['CUSTOMER', 'DELIVERY_DRIVER'], {
        category: 'ORDER',
        data: { orderId: 'o1' },
      }),
    ).toBe('CUSTOMER');
  });

  it('uses the vendor view when the payload names a vendor order', () => {
    expect(audienceForRoles(['CUSTOMER', 'VENDOR'], { data: { vendorOrderId: 'vo1' } })).toBe('VENDOR');
  });

  it('defaults to customer for a plain shopper', () => {
    expect(audienceForRoles(['CUSTOMER'], { category: 'DELIVERY', data: { deliveryId: 'd1' } })).toBe(
      'CUSTOMER',
    );
  });

  it('treats a credited delivery earning as driver business', () => {
    // Settlement files this under DELIVERY with only an earningId, so it used to
    // fall through to CUSTOMER and resolve to no target at all.
    expect(audienceForRoles(['CUSTOMER', 'DELIVERY_DRIVER'], { category: 'DELIVERY', data: { earningId: 'e1' } })).toBe(
      'DRIVER',
    );
  });

  it('routes a driver-application decision to the driver even before approval', () => {
    // These arrive precisely when DELIVERY_DRIVER is not yet an approved role, so
    // gating on the held roles would send the applicant nowhere.
    expect(
      audienceForRoles(['CUSTOMER'], { category: 'ROLE_APPLICATION', data: { roleCode: 'DELIVERY_DRIVER' } }),
    ).toBe('DRIVER');
  });

  it('does not hijack a job-seeker application that happens to carry an applicationId', () => {
    expect(audienceForRoles(['CUSTOMER'], { category: 'JOB', data: { applicationId: 'a1' } })).toBe('CUSTOMER');
  });

  it('resolves a courier-leg offer to the driver even with no deliveryId', () => {
    // Dispatch's shipping-leg offer deliberately carries driverJobId, never
    // deliveryId — a courier leg is not a marketplace OrderDelivery. This used
    // to match no driver branch and fall through to CUSTOMER, sending the
    // driver to the customer's own shipment tracker.
    expect(
      audienceForRoles(['CUSTOMER', 'DELIVERY_DRIVER'], {
        category: 'DELIVERY',
        data: { driverJobId: 'leg1', jobKind: 'FIRST_MILE', reference: 'BML-ABCD2345' },
      }),
    ).toBe('DRIVER');
  });

  it('still resolves a customer-audience shipping notification to CUSTOMER', () => {
    // The same payload shape reaching an account that holds no driver role
    // must keep going to the customer tracker — this branch is additive, not
    // a wider CUSTOMER-to-DRIVER reassignment.
    expect(
      audienceForRoles(['CUSTOMER'], {
        category: 'DELIVERY',
        data: { driverJobId: 'leg1', jobKind: 'FIRST_MILE', reference: 'BML-ABCD2345' },
      }),
    ).toBe('CUSTOMER');
  });

  it('resolves the employer-received events to EMPLOYER, keyed on the event — the data keys alone are shared with the applicant side', () => {
    for (const event of ['JOB_APPLICATION_RECEIVED', 'JOB_APPLICATION_WITHDRAWN', 'JOB_LISTING_MODERATED']) {
      expect(audienceForRoles(['CUSTOMER', 'EMPLOYER'], { category: 'JOB', event, data: { applicationId: 'a1' } })).toBe('EMPLOYER');
    }
  });

  it('keeps an applicant-received event on CUSTOMER even for an account that also holds EMPLOYER', () => {
    // Same category, same applicationId key, but JOB_APPLICATION_SUBMITTED is
    // only ever sent to the applicant -- an employer who also applied to a
    // job elsewhere must land on their own application, not someone else's.
    expect(
      audienceForRoles(['CUSTOMER', 'EMPLOYER'], { category: 'JOB', event: 'JOB_APPLICATION_SUBMITTED', data: { applicationId: 'a1' } }),
    ).toBe('CUSTOMER');
  });

  it('resolves an employer account-status event to EMPLOYER', () => {
    expect(audienceForRoles(['CUSTOMER', 'EMPLOYER'], { category: 'ACCOUNT', data: { employerProfileId: 'e1' } })).toBe('EMPLOYER');
  });

  it('resolves a listing assignment invite to AGENT, and the accepted-assignment notification to OWNER', () => {
    expect(
      audienceForRoles(['CUSTOMER', 'REAL_ESTATE_AGENT'], { category: 'PROPERTY', event: 'PROPERTY_ASSIGNMENT_INVITED', data: { listingId: 'l1', assignmentId: 'as1' } }),
    ).toBe('AGENT');
    expect(
      audienceForRoles(['CUSTOMER', 'PROPERTY_OWNER'], { category: 'PROPERTY', event: 'PROPERTY_ASSIGNMENT_ACCEPTED', data: { listingId: 'l1', assignmentId: 'as1' } }),
    ).toBe('OWNER');
  });

  it('resolves an enquiry/viewing notification to whichever of agent or owner actually holds the role — the API only sends it to the real lister', () => {
    expect(
      audienceForRoles(['CUSTOMER', 'REAL_ESTATE_AGENT'], { category: 'PROPERTY', event: 'PROPERTY_ENQUIRY_CREATED', data: { enquiryId: 'enq1', listingId: 'l1' } }),
    ).toBe('AGENT');
    expect(
      audienceForRoles(['CUSTOMER', 'PROPERTY_OWNER'], { category: 'PROPERTY', event: 'PROPERTY_VIEWING_REQUESTED', data: { viewingId: 'v1', listingId: 'l1' } }),
    ).toBe('OWNER');
  });

  it('keeps the enquirer side on CUSTOMER even for an account that also holds PROPERTY_OWNER', () => {
    // MESSAGE_RECEIVED/PROPERTY_ENQUIRY_CLOSED are only ever sent to the
    // enquirer, never the lister, regardless of what other roles they hold.
    expect(
      audienceForRoles(['CUSTOMER', 'PROPERTY_OWNER'], { category: 'PROPERTY', event: 'MESSAGE_RECEIVED', data: { enquiryId: 'enq1' } }),
    ).toBe('CUSTOMER');
  });

  it('does not route a real-estate account-status event to an unrelated agent/owner role the recipient does not hold', () => {
    expect(audienceForRoles(['CUSTOMER', 'REAL_ESTATE_AGENT'], { category: 'ACCOUNT', data: { propertyOwnerProfileId: 'o1' } })).toBe('CUSTOMER');
    expect(audienceForRoles(['CUSTOMER', 'PROPERTY_OWNER'], { category: 'ACCOUNT', data: { agentProfileId: 'ag1' } })).toBe('CUSTOMER');
  });
});

describe('multi-leg shipping', () => {
  it('sends every customer shipping event to the one tracker', () => {
    // The whole point of the unified view: booked, collected, in transit and
    // ready-to-collect all open the same page, not a page per leg.
    for (const event of ['SHIPMENT_STATUS', 'SHIPMENT_COURIER']) {
      expect(
        notificationHref({ category: 'DELIVERY', event, data: { shipmentId: 's1', reference: 'BML-ABCD2345' } }, 'CUSTOMER'),
      ).toBe('/dashboard/shipments/BML-ABCD2345');
    }
  });

  it('opens the driver on their own leg, not the shipment', () => {
    expect(
      notificationHref(
        { category: 'DELIVERY', event: 'SHIPMENT_LEG_OFFERED', data: { driverJobId: 'leg1', jobKind: 'FIRST_MILE', reference: 'BML-ABCD2345' } },
        'DRIVER',
      ),
    ).toBe('/dashboard/driver/shipping/leg1');
  });

  it('still prefers a marketplace delivery link when both are somehow present', () => {
    // A driver notification carrying both is a bug upstream, but routing to the
    // delivery is the safer of the two: it is the older, more-used path.
    expect(
      notificationHref({ category: 'DELIVERY', data: { deliveryId: 'd1', driverJobId: 'leg1' } }, 'DRIVER'),
    ).toBe('/dashboard/driver/jobs/d1');
  });

  it('escapes a reference rather than trusting it into a URL', () => {
    expect(notificationHref({ data: { reference: 'BML /../x' } }, 'CUSTOMER')).toBe(
      '/dashboard/shipments/BML%20%2F..%2Fx',
    );
  });
});
