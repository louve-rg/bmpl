/** Notification TYPE (legacy top-level enum; kept for back-compat). Mirrors the
 *  Prisma `NotificationType` enum. New code should also set a `NotificationCategory`. */
export const NOTIFICATION_TYPES = [
  'ACCOUNT',
  'ROLE_APPLICATION',
  'ROLE_STATUS',
  'SECURITY',
  'SYSTEM',
  'MARKETPLACE',
] as const;

export type NotificationType = (typeof NOTIFICATION_TYPES)[number];

export const NOTIFICATION_CHANNELS = ['IN_APP', 'EMAIL', 'PUSH'] as const;
export type NotificationChannel = (typeof NOTIFICATION_CHANNELS)[number];

/**
 * Notification CATEGORY (M16) — the module-aligned taxonomy the notification
 * center filters by. Every notification event carries exactly one category.
 */
export const NOTIFICATION_CATEGORIES = [
  'ORDER',
  'PAYMENT',
  'DELIVERY',
  'DRIVER',
  'VENDOR',
  'ACCOUNT',
  'ROLE_APPLICATION',
  'ADMIN_ALERT',
  'SECURITY',
  'MESSAGE',
  'SYSTEM',
  'JOB',
  'PROPERTY',
  'PROMOTION',
  'PASSENGER',
] as const;
export type NotificationCategory = (typeof NOTIFICATION_CATEGORIES)[number];

/**
 * Categories a user's stored preference can never suppress in-app delivery
 * for — a security event, an account state change, a staff operational
 * alert, or a money event are not things a person can discover by browsing,
 * and must not be silenceable. Enforced in exactly one place
 * (`NotificationsService.notifyUsers`) so it can't drift from a condition
 * re-derived at a call site.
 */
export const NEVER_SUPPRESSED_CATEGORIES: readonly NotificationCategory[] = [
  'SECURITY',
  'ACCOUNT',
  'ADMIN_ALERT',
  'PAYMENT',
];

/** Human labels for the notification center filter chips. */
export const NOTIFICATION_CATEGORY_LABELS: Record<NotificationCategory, string> = {
  ORDER: 'Orders',
  PAYMENT: 'Payments',
  DELIVERY: 'Delivery',
  DRIVER: 'Driver',
  VENDOR: 'Vendor',
  ACCOUNT: 'Account',
  ROLE_APPLICATION: 'Applications',
  ADMIN_ALERT: 'Admin alerts',
  SECURITY: 'Security',
  MESSAGE: 'Messages',
  SYSTEM: 'System',
  JOB: 'Jobs',
  PROPERTY: 'Real Estate',
  PROMOTION: 'Marketing',
  PASSENGER: 'Passenger',
};

/** Categories surfaced in the ADMIN notification center. */
export const ADMIN_NOTIFICATION_CATEGORIES: readonly NotificationCategory[] = ['ADMIN_ALERT', 'SECURITY'];

/** Default category for a legacy `NotificationType` when a caller doesn't set one. */
export const NOTIFICATION_TYPE_TO_CATEGORY: Record<NotificationType, NotificationCategory> = {
  ACCOUNT: 'ACCOUNT',
  ROLE_APPLICATION: 'ROLE_APPLICATION',
  ROLE_STATUS: 'ROLE_APPLICATION',
  SECURITY: 'SECURITY',
  SYSTEM: 'SYSTEM',
  MARKETPLACE: 'ORDER',
};

/**
 * Canonical machine event keys (the `event` column). Stable identifiers a client
 * can switch on for deep-linking/icons, independent of the display copy.
 */
export const NOTIFICATION_EVENTS = [
  // customer / order + payment + delivery
  'ORDER_PLACED',
  'ORDER_CANCELLED',
  'BACK_IN_STOCK',
  'PAYMENT_AUTHORIZED',
  'DELIVERY_DRIVER_ASSIGNED',
  'DELIVERY_DRIVER_ACCEPTED',
  'DELIVERY_PICKUP_CONFIRMED',
  'DELIVERY_IN_TRANSIT',
  'DELIVERY_ARRIVING',
  'DELIVERY_DELIVERED',
  'DELIVERY_CANCELLED',
  'DELIVERY_PROOF_AVAILABLE',
  'DELIVERY_EXCEPTION_RAISED',
  // Wallet P2P transfers (WALLET-P2P-RECEIVED-NOTIFICATION) — distinct from
  // PAYMENT_AUTHORIZED above, which is a marketplace checkout; this is money
  // arriving from another user's wallet, not a purchase.
  'WALLET_TRANSFER_RECEIVED',
  // MDF-1730: an administrator granted test/simulation credit to someone
  // else's wallet. Recipient only, same shape as WALLET_TRANSFER_RECEIVED
  // above — the administrator already gets a 2xx receipt for the action
  // they just took. selfServiceTestCredit deliberately has NO event: there
  // the actor and the recipient are the same person, so that same "the
  // actor already has their receipt" rule means no notification is owed.
  'WALLET_TEST_CREDIT_GRANTED',
  // vendor
  'VENDOR_NEW_ORDER',
  'VENDOR_APPROVED',
  'VENDOR_REJECTED',
  'PRODUCT_MODERATED',
  // driver
  'DRIVER_NEW_ASSIGNMENT',
  'DRIVER_ASSIGNMENT_CANCELLED',
  'DRIVER_REASSIGNED',
  'DRIVER_DELIVERY_COMPLETED',
  'DRIVER_VEHICLE_MODERATED',
  // account / roles
  'ROLE_STATUS_CHANGED',
  'ROLE_MORE_INFO_REQUESTED',
  // admin alerts
  'ADMIN_VENDOR_APPLICATION',
  'ADMIN_ROLE_APPLICATION',
  'ADMIN_ORDER_EXCEPTION',
  'ADMIN_FAILED_DELIVERY',
  // MDF-1880: ADMIN_FAILED_DELIVERY is OrderDelivery-specific (its own
  // pickup/delivery PIN lock) — reusing it for a VendorOrder pickup-PIN
  // lock would be the BMPL-214 disease again. VendorOrder has no analogue
  // of OrderDelivery's pickupVerificationStatus/deliveryVerificationStatus
  // at all, so a lockout here was previously silent: nobody was told.
  'ADMIN_VENDOR_PICKUP_PIN_LOCKED',
  'ADMIN_SECURITY_ALERT',
  // MDF-1763: the global wallet ledger failed to net to zero for a currency.
  // Deliberately its own event, not a reuse of ADMIN_ORDER_EXCEPTION — that
  // code names one vendor-order's settlement failing, a different and much
  // narrower thing than the whole ledger disagreeing with itself. Reusing it
  // here would be exactly the BMPL-214 disease (JOB_REPORTED,
  // PROPERTY_LISTING_REPORTED, REVIEW_REPORTED below) this file already
  // fixed once for unrelated alerts.
  'ADMIN_LEDGER_IMBALANCE',
  // messaging (M17)
  'MESSAGE_RECEIVED',
  'MESSAGE_ATTACHMENT',
  'SUPPORT_RESPONSE',
  'CONVERSATION_CLOSED',
  // Belize Connect / jobs (BMPL-149) — every one of these previously reused
  // the marketplace's PRODUCT_MODERATED, so notification analytics could not
  // tell a job event from a product one.
  'JOB_APPLICATION_RECEIVED',
  'JOB_APPLICATION_SUBMITTED',
  'JOB_APPLICATION_WITHDRAWN',
  'JOB_APPLICATION_STATUS_CHANGED',
  'JOB_INTERVIEW_SCHEDULED',
  'JOB_INTERVIEW_UPDATED',
  'ADMIN_JOB_LISTING_SUBMITTED',
  'JOB_LISTING_MODERATED',
  'JOB_REPORTED', // BMPL-214 — was ADMIN_ORDER_EXCEPTION, a settlement-failure code
  // Real estate (BMPL-149) — same disease as jobs, same fix.
  'ADMIN_PROPERTY_LISTING_SUBMITTED',
  'PROPERTY_LISTING_STATUS_CHANGED',
  'PROPERTY_ASSIGNMENT_INVITED',
  'PROPERTY_ASSIGNMENT_ACCEPTED',
  'PROPERTY_ASSIGNMENT_ENDED', // the owner ended an agent's assignment (MDF-1306)
  'PROPERTY_ENQUIRY_CREATED',
  'PROPERTY_ENQUIRY_CLOSED',
  'PROPERTY_VIEWING_REQUESTED',
  'PROPERTY_VIEWING_UPDATED',
  'PROPERTY_LISTING_REPORTED', // BMPL-214 — was ADMIN_ORDER_EXCEPTION
  // Saved-search alerts (WS-BC-BACKEND) — a new listing matched a user's saved search.
  'SAVED_SEARCH_JOB_MATCH',
  'SAVED_SEARCH_PROPERTY_MATCH',
  // Reviews (BMPL-149) — same disease, one more vertical.
  'REVIEW_RECEIVED',
  'REVIEW_RESPONSE_RECEIVED',
  'REVIEW_REPORTED', // BMPL-214 — was ADMIN_ORDER_EXCEPTION
  // Promotions (BMPL-219) — emitted in production since M26 but never added
  // here; the catalog is what was wrong, not the emitted code.
  'PROMOTION_REPORTED',
  'PROMOTION_SUBMITTED',
  'PROMOTION_MODERATED',
  // Shipping (BMPL-219) — same gap, a whole vertical missing from the catalog.
  'SHIPMENT_LEG_OFFERED',
  'SHIPMENT_LEG_DISPATCH_EXHAUSTED',
  'SHIPMENT_COURIER',
  'SHIPMENT_LEG_CANCELLED',
  'SHIPMENT_EXCEPTION',
  'SHIPMENT_STATUS',
  'SHIPMENT_REROUTED', // BMPL-343 — a reroute's own notice, distinct from SHIPMENT_STATUS
  // BMPL-345: the shipment's own ETA moved materially since the customer was
  // last told — never emitted while the new ETA is UNKNOWN.
  'SHIPMENT_ETA_CHANGED',
  // A driver-worked leg has sat with zero eligible drivers past the alert
  // threshold — distinct from SHIPMENT_LEG_DISPATCH_EXHAUSTED
  // (that one means a driver existed and declined the offer N times; this one
  // means nobody was ever offered it because nobody eligible was online).
  'SHIPMENT_COURIER_UNAVAILABLE',
  // CLOSE-17: a sweep (sweepExpiredOffers/sweepUndispatched/
  // sweepExhaustedRecovery) threw processing this leg and skipped it rather
  // than aborting the rest of the batch — distinct from both EXHAUSTED and
  // UNAVAILABLE above, which describe the LEG's own state; this one is an
  // engineering fault in the sweep itself.
  'SHIPMENT_LEG_SWEEP_FAILED',
  // Carrier self-service (MDF-526/MDF-528/MDF-530) — emitted by the provider
  // lifecycle and route-schedule paths since those landed; the catalog never
  // caught up.
  'ROUTE_SCHEDULE_CHANGED',
  'SHIPPING_PROVIDER_STATUS_CHANGED',
  'SHIPMENT_LEG_OPERATOR_REJECTED',
  // EDW-P3: the customer-facing counterpart to a courier leg being claimed or
  // assigned to a driver — distinct from the existing SHIPMENT_LEG_OFFERED
  // (that one is driver-facing, before anyone has taken the leg).
  'SHIPMENT_LEG_DRIVER_ASSIGNED',
  // MDF-718: a terminal company's own MANAGER asked an admin to unlock a
  // locked collection — routed through notifyAdmins('logistics.operate', ...)
  // the same way SHIPMENT_EXCEPTION already reaches logistics.read.
  'SHIPMENT_COLLECTION_UNLOCK_REQUESTED',
] as const;
export type NotificationEvent = (typeof NOTIFICATION_EVENTS)[number];
