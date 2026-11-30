/**
 * Where a notification should take you when you click it.
 *
 * Notifications already carry a structured `data` payload — `{ orderId,
 * deliveryId, vendorOrderId, … }` — but nothing consumed it: clicking marked the
 * item read and left you where you were. A driver told "New delivery offer" then
 * had to go and find the delivery themselves.
 *
 * Pure and framework-free so the same rules serve the bell, the notifications
 * page and (later) push handling, and so the mapping is unit-testable without a
 * browser.
 *
 * SECURITY: this resolves a *route*, never permission. Every target is an
 * ordinary authorized page — a recipient who cannot view the entity gets that
 * page's normal 403/404. The resolver never encodes anything secret, and a
 * notification the user should not have received cannot become access by being
 * clicked.
 */

/** The audience whose routes we are resolving. Same event, different pages. */
export type NotificationAudience = 'CUSTOMER' | 'VENDOR' | 'DRIVER' | 'EMPLOYER' | 'AGENT' | 'OWNER';

export interface NotificationLinkInput {
  category?: string | null;
  event?: string | null;
  data?: Record<string, unknown> | null;
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);

/**
 * Resolve a click target, or null when there is nothing specific to open.
 *
 * Returning null is a real answer: a broadcast announcement has no entity, and
 * sending the user to a generic dashboard would be a worse outcome than leaving
 * them where they are. Callers treat null as "mark read only".
 */
export function notificationHref(
  n: NotificationLinkInput,
  audience: NotificationAudience = 'CUSTOMER',
): string | null {
  const d = (n.data ?? {}) as Record<string, unknown>;
  const deliveryId = str(d.deliveryId);
  const vendorOrderId = str(d.vendorOrderId);
  const orderId = str(d.orderId);
  const vehicleId = str(d.vehicleId);
  const conversationId = str(d.conversationId);
  const earningId = str(d.earningId);
  // Multi-leg shipping. A shipment is tracked by its customer-facing reference,
  // not its id, so that is what the link carries; a courier leg opens the
  // driver's own job screen for that leg.
  const shipmentReference = str(d.reference);
  const driverJobId = str(d.driverJobId);
  // Belize Connect (jobs) and Real Estate. Both audiences' data shapes were
  // never read here at all -- every notification either module sent landed
  // every click on "mark read, go nowhere." See notification-links.test.ts
  // for the full catalog this was checked against.
  const applicationId = str(d.applicationId);
  const jobId = str(d.jobId);
  const enquiryId = str(d.enquiryId);
  const listingId = str(d.listingId);
  const assignmentId = str(d.assignmentId);
  const viewingId = str(d.viewingId);
  // A DELIVERY_DRIVER role application. Keyed on roleCode, not on the presence of
  // an applicationId: job applications carry that key too, and routing a Belize
  // Connect notification to the driver documents page would be worse than not
  // routing it at all.
  const isDriverApplication = str(d.roleCode) === 'DELIVERY_DRIVER';

  // Messaging is unambiguous across audiences — the thread is the thread.
  // `c`, not `conversation`: apps/web/app/dashboard/messages/page.tsx only
  // ever reads `search.get('c')` (the same param MessageButton's own
  // post-open redirect and the shipping recipient/courier links already
  // use) -- `conversation` reached no code at all, so clicking a MESSAGE
  // notification landed on the messages list with nothing preselected.
  if (conversationId) return `/dashboard/messages?c=${conversationId}`;

  if (audience === 'DRIVER') {
    // A driver's delivery notification is always about work they must act on,
    // so it opens the job itself rather than a list they then have to search.
    if (deliveryId) return `/dashboard/driver/jobs/${deliveryId}`;
    // A shipment courier leg is a different record on a different route, so it
    // cannot reuse the delivery link above.
    if (driverJobId) return `/dashboard/driver/shipping/${driverJobId}`;
    // A vehicle approval/rejection is about one vehicle, and the vehicle profile
    // is where its status and rejection reason live.
    if (vehicleId) return '/dashboard/driver/vehicles';
    // Money events open the earnings ledger. There is no per-earning page, so a
    // specific earningId still resolves to the list that contains it rather than
    // to a route that would 404.
    if (earningId || n.category === 'PAYMENT') return '/dashboard/driver/earnings';
    // A document problem (expired licence, missing registration) and an
    // application decision are both handled from Application & Documents.
    if (isDriverApplication || n.category === 'ROLE_APPLICATION') return '/dashboard/driver/documents';
    // Everything else about the account — profile photo moderation above all —
    // belongs on the driver profile, where the photo and its status are shown.
    if (n.category === 'ACCOUNT') return '/dashboard/driver/profile';
    return null;
  }

  if (audience === 'VENDOR') {
    if (vendorOrderId) return `/dashboard/orders/${vendorOrderId}`;
    if (deliveryId) return '/dashboard/delivery';
    return null;
  }

  if (audience === 'EMPLOYER') {
    if (applicationId) return `/dashboard/employer/applications/${applicationId}`;
    if (jobId) return `/dashboard/employer/jobs/${jobId}`;
    if (n.category === 'ACCOUNT') return '/dashboard/employer';
    return null;
  }

  if (audience === 'AGENT') {
    // assignmentId before listingId: an invited-but-not-yet-accepted agent
    // cannot open the listing itself (PropertyService only grants an agent
    // access once their assignment is ACCEPTED) -- the listing link would
    // 404 on the exact notification that announces the invite.
    if (assignmentId) return '/dashboard/real-estate-agent/assignments';
    if (enquiryId) return `/dashboard/real-estate-agent/enquiries/${enquiryId}`;
    if (viewingId) return '/dashboard/real-estate-agent/viewings';
    if (listingId) return `/dashboard/real-estate-agent/listings/${listingId}`;
    if (n.category === 'ACCOUNT') return '/dashboard/real-estate-agent/profile';
    return null;
  }

  if (audience === 'OWNER') {
    if (enquiryId) return `/dashboard/property-owner/enquiries/${enquiryId}`;
    if (viewingId) return '/dashboard/property-owner/viewings';
    if (listingId) return `/dashboard/property-owner/listings/${listingId}`;
    if (n.category === 'ACCOUNT') return '/dashboard/property-owner/profile';
    return null;
  }

  // CUSTOMER. Order tracking is the page that answers "where is my thing?",
  // which is what every delivery-stage notification is really asking.
  if (orderId) return `/orders/${orderId}`;
  if (vendorOrderId) return `/orders/${vendorOrderId}`;
  if (deliveryId) return `/orders?delivery=${deliveryId}`;
  // Every shipping event — booked, collected, in transit, ready to collect —
  // opens the ONE tracker. The whole point of the unified view is that the
  // customer never needs a different page per leg.
  if (shipmentReference) return `/dashboard/shipments/${encodeURIComponent(shipmentReference)}`;
  // A job applicant and a property enquirer are both ordinary CUSTOMER-role
  // accounts here (job-seeker/property-seeker routes are gated on CUSTOMER,
  // not a separate role) -- their own application/enquiry is theirs to open.
  if (applicationId) return `/dashboard/jobs/applications/${applicationId}`;
  if (enquiryId) return `/dashboard/properties/enquiries/${enquiryId}`;
  // No per-viewing detail page exists for any audience; the list that
  // contains it is the honest target, same as earningId below for DRIVER.
  if (viewingId) return '/dashboard/properties/viewings';
  // Saved-search alerts (PR #957). A single match opens that one listing;
  // two or more opens the browse page, which is more useful than guessing
  // which of several the user meant by clicking the notification.
  if (n.event === 'SAVED_SEARCH_JOB_MATCH' || n.event === 'SAVED_SEARCH_PROPERTY_MATCH') {
    const count = typeof d.count === 'number' ? d.count : null;
    const listings = Array.isArray(d.listings) ? (d.listings as Array<Record<string, unknown>>) : [];
    const onlySlug = count === 1 ? str(listings[0]?.slug) : null;
    if (d.kind === 'JOBS') return onlySlug ? `/jobs/${onlySlug}` : '/jobs';
    if (d.kind === 'PROPERTIES') return onlySlug ? `/properties/${onlySlug}` : '/properties';
    return null;
  }
  return null;
}

/**
 * Best audience for a recipient holding these roles.
 *
 * A single account is frequently a customer AND a driver, and the same delivery
 * event means different things to each. Driver wins when the notification is
 * about delivery work, because that is the role with an action attached; a
 * customer reading the same event only needs to watch progress.
 */
export function audienceForRoles(
  roleCodes: readonly string[],
  n: NotificationLinkInput,
): NotificationAudience {
  const d = (n.data ?? {}) as Record<string, unknown>;
  const isDriverRole = roleCodes.includes('DELIVERY_DRIVER');
  const isVendorRole = roleCodes.includes('VENDOR');
  const isEmployerRole = roleCodes.includes('EMPLOYER');
  const isAgentRole = roleCodes.includes('REAL_ESTATE_AGENT');
  const isOwnerRole = roleCodes.includes('PROPERTY_OWNER');

  if (isDriverRole && n.category === 'DELIVERY' && str(d.deliveryId)) return 'DRIVER';
  // A shipping courier leg offer carries driverJobId, never deliveryId — it is
  // not a marketplace OrderDelivery. Without this branch it fell through to
  // CUSTOMER and sent the driver to the customer's own shipment tracker.
  if (isDriverRole && n.category === 'DELIVERY' && str(d.driverJobId)) return 'DRIVER';
  if (isDriverRole && n.category === 'ACCOUNT' && str(d.vehicleId)) return 'DRIVER';
  // "Earning credited" is filed under DELIVERY and carries only an earningId, so
  // it fell through to CUSTOMER and opened nothing. Money a driver was paid is
  // unambiguously driver business.
  if (isDriverRole && str(d.earningId)) return 'DRIVER';
  // A decision on the DELIVERY_DRIVER role application belongs to the driver even
  // while the role itself is still PENDING — which is precisely when these arrive.
  if (str(d.roleCode) === 'DELIVERY_DRIVER') return 'DRIVER';
  if (isVendorRole && str(d.vendorOrderId)) return 'VENDOR';

  // Belize Connect. category JOB + applicationId/jobId is carried by BOTH the
  // employer-received and the applicant-received events (JobApplicationService
  // sends the same keys to each side) — the role alone can't tell them apart,
  // so this is gated on the specific events the employer side actually fires,
  // not on the data keys. Anything else falls through to CUSTOMER, which is
  // correct: an applicant is an ordinary CUSTOMER-role account here.
  const EMPLOYER_EVENTS = new Set(['JOB_APPLICATION_RECEIVED', 'JOB_APPLICATION_WITHDRAWN', 'JOB_LISTING_MODERATED']);
  if (isEmployerRole && n.category === 'JOB' && EMPLOYER_EVENTS.has(String(n.event))) return 'EMPLOYER';
  if (isEmployerRole && n.category === 'ACCOUNT' && str(d.employerProfileId)) return 'EMPLOYER';

  // Real Estate. PROPERTY_ENQUIRY_CREATED / PROPERTY_VIEWING_REQUESTED /
  // PROPERTY_VIEWING_UPDATED go to whichever of owner or agent is this one
  // listing's actual lister — the API only ever sends it to the account that
  // is, so holding the role is the real signal (someone who is not this
  // listing's lister never receives it). An account holding BOTH roles is
  // resolved to AGENT first; genuinely ambiguous, and no worse than the
  // existing VENDOR/CUSTOMER tie-break above.
  const LISTER_EVENTS = new Set(['PROPERTY_ENQUIRY_CREATED', 'PROPERTY_VIEWING_REQUESTED', 'PROPERTY_VIEWING_UPDATED']);
  if (isAgentRole && n.category === 'PROPERTY' && (String(n.event) === 'PROPERTY_ASSIGNMENT_INVITED' || String(n.event) === 'PROPERTY_ASSIGNMENT_ENDED' || LISTER_EVENTS.has(String(n.event)))) return 'AGENT';
  if (isAgentRole && n.category === 'ACCOUNT' && str(d.agentProfileId)) return 'AGENT';
  if (isOwnerRole && n.category === 'PROPERTY' && (String(n.event) === 'PROPERTY_ASSIGNMENT_ACCEPTED' || LISTER_EVENTS.has(String(n.event)))) return 'OWNER';
  if (isOwnerRole && n.category === 'ACCOUNT' && str(d.propertyOwnerProfileId)) return 'OWNER';

  return 'CUSTOMER';
}
