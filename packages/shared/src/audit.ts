/** Canonical audit action codes. Mirrors Prisma `AuditAction` enum. */
export const AUDIT_ACTIONS = [
  'USER_REGISTERED',
  'USER_LOGGED_IN',
  'USER_SUSPENDED',
  'USER_RESTORED',
  'EMAIL_VERIFIED',
  'PASSWORD_RESET',
  'ROLE_APPLICATION_SUBMITTED',
  'ROLE_APPLICATION_MORE_INFO_REQUESTED',
  'ROLE_APPLICATION_INFO_PROVIDED',
  'ROLE_APPROVED',
  'ROLE_REJECTED',
  'ROLE_SUSPENDED',
  'ROLE_RESTORED',
  'ROLE_REVOKED',
  'ROLE_SWITCHED',
  'ADMIN_PERMISSION_GRANTED',
  'ADMIN_PERMISSION_REVOKED',
  'NOTIFICATION_BROADCAST',
  // ---- Marketplace: Categories (Phase 2 · M1) ----
  'CATEGORY_CREATED',
  'CATEGORY_UPDATED',
  'CATEGORY_DELETED',
  // ---- Marketplace: Vendors (Phase 2 · M2) ----
  'VENDOR_PROFILE_SUBMITTED',
  'VENDOR_APPROVED',
  'VENDOR_REJECTED',
  'VENDOR_SUSPENDED',
  'VENDOR_RESTORED',
  // Designating a storefront / driver profile as a simulation account. Security
  // relevant: the vendor flag is what makes an order a test order, and the driver
  // flag is what decides who may be offered one.
  'VENDOR_TEST_MODE_CHANGED',
  'DRIVER_TEST_MODE_CHANGED',
  // ---- Marketplace: Products (Phase 2 · M4) ----
  'PRODUCT_CREATED',
  'PRODUCT_SUBMITTED',
  'PRODUCT_APPROVED',
  'PRODUCT_REJECTED',
  'PRODUCT_SUSPENDED',
  'PRODUCT_ARCHIVED',
  'PRODUCT_DELETED',
  // ---- Marketplace: Inventory (Phase 2 · M6) ----
  'INVENTORY_ADJUSTED',
  // ---- Marketplace: Orders (Phase 3 · M10) ----
  'ORDER_CREATED',
  'ORDER_RESERVATION_RELEASED', // admin/maintenance release of an order's inventory reservations (M10.1)
  'ORDER_RESERVATION_RELEASE_FAILED', // refused: a vendor-order was already picked up/delivered (API-AUDIT-REFUSED-ACTIONS)
  // Customer-initiated whole-order cancellation (owner-approved scope): who
  // cancelled travels in actorId, reason + escrow return in newValue.
  'ORDER_CANCELLED',
  // ---- Marketplace: Payments (Phase 3 · M11 — foundation, no money movement) ----
  'PAYMENT_CREATED',
  'PAYMENT_STATE_CHANGED',
  'WALLET_HOLD_CREATED',
  'WALLET_HOLD_RELEASED',
  'IDEMPOTENCY_KEY_REPLAYED',
  // ---- Wallet authorization & escrow (Phase 3 · M12 — first real money movement) ----
  'PAYMENT_AUTHORIZED',
  'PAYMENT_AUTHORIZATION_FAILED',
  'WALLET_VALIDATION_FAILED',
  'ESCROW_FUNDS_HELD', // customer wallet → escrow (authorization)
  'ESCROW_FUNDS_RELEASED', // escrow → customer wallet (release/rollback)
  'WALLET_TRANSACTION_POSTED',
  // ---- Logistics: Driver Management (Phase 4 · M14) ----
  'DRIVER_PROFILE_UPSERTED',
  'DRIVER_AVAILABILITY_CHANGED',
  'DRIVER_VEHICLE_APPROVED',
  'DRIVER_VEHICLE_REJECTED',
  // The driver's own queue ordering. Recorded because it is a driver-initiated
  // write against delivery rows, even though it changes only display sequence.
  'DRIVER_QUEUE_REORDERED',
  // ---- Logistics: Dispatch & Delivery Execution (Phase 4 · M15) ----
  'DELIVERY_ASSIGNED',
  'DELIVERY_REASSIGNED',
  'DELIVERY_ASSIGNMENT_CANCELLED',
  'DELIVERY_ACCEPTED',
  'DELIVERY_DECLINED',
  'DELIVERY_PICKUP_CONFIRMED',
  'DELIVERY_IN_TRANSIT',
  'DELIVERY_ARRIVING',
  // MDF-927: driver-reported, not staff-reported -- see DeliveryStatus.EXCEPTION.
  'DELIVERY_EXCEPTION_RAISED',
  'DELIVERY_COMPLETED',
  'DELIVERY_POD_UPLOADED',
  'DELIVERY_PICKUP_PIN_FAILED',
  'DELIVERY_DELIVERY_PIN_FAILED',
  // MDF-1839: the admin write that finally backs the lockout message's own
  // "ask an admin to verify" promise — see DispatchService.overridePin.
  'DELIVERY_PICKUP_PIN_OVERRIDDEN',
  'DELIVERY_DELIVERY_PIN_OVERRIDDEN',
  'INVENTORY_FULFILLED',
  // ---- Messaging & Order Communication (Phase 4 · M17) ----
  'CONVERSATION_CREATED',
  'CONVERSATION_CLOSED',
  'CONVERSATION_REOPENED',
  'MESSAGE_SENT',
  'MESSAGE_DELETED',
  'MESSAGE_ATTACHMENT_ADDED',
  'SUPPORT_JOINED',
  'INTERNAL_NOTE_ADDED',
  // ---- Settlement & Earnings (Phase 3 · M18) ----
  'SETTLEMENT_CALCULATED',
  'SETTLEMENT_POSTED',
  'SETTLEMENT_FAILED',
  'ESCROW_RELEASED_SETTLEMENT',
  'DRIVER_EARNING_POSTED',
  'VENDOR_SETTLEMENT_POSTED',
  'PLATFORM_FEE_POSTED',
  'PAYMENT_SETTLING',
  'PAYMENT_SETTLED',
  'PLATFORM_FEE_CONFIG_UPDATED',
  // ---- Pickup fulfilment (Phase 3 · M18.1) ----
  'VENDOR_ORDER_READY_FOR_PICKUP',
  'VENDOR_ORDER_PICKED_UP',
  'VENDOR_ORDER_PICKUP_PIN_FAILED',
  'VENDOR_ORDER_CANCELLED',
  // ---- Reviews & Ratings (Phase 4 · M19) ----
  'REVIEW_CREATED',
  'REVIEW_EDITED',
  'REVIEW_MODERATED',
  'REVIEW_RESPONSE_ADDED',
  'REVIEW_RESPONSE_EDITED',
  'REVIEW_REPORTED',
  'REVIEW_REPORT_RESOLVED',
  // ---- Platform Operations (Phase 4 · M23) ----
  'PLATFORM_SETTING_UPDATED',
  // ---- Real Estate (Phase 6 · M25) ----
  'PROPERTY_OWNER_PROFILE_UPSERTED',
  'REAL_ESTATE_AGENT_PROFILE_UPSERTED',
  'AGENCY_PROFILE_UPSERTED',
  'PROPERTY_CREATED',
  'PROPERTY_UPDATED',
  'PROPERTY_SUBMITTED',
  'PROPERTY_MODERATED',
  'PROPERTY_PUBLISHED',
  'PROPERTY_STATUS_CHANGED',
  'PROPERTY_ASSIGNMENT_CHANGED',
  'AGENCY_AGENT_LINK_CHANGED',
  'PROPERTY_ENQUIRY_CREATED',
  'PROPERTY_ENQUIRY_UPDATED',
  'PROPERTY_VIEWING_REQUESTED',
  'PROPERTY_VIEWING_UPDATED',
  'PROPERTY_REPORTED',
  'PROPERTY_REPORT_RESOLVED',
  // ---- Belize Connect Jobs (Phase 5 · M24) ----
  'EMPLOYER_PROFILE_UPSERTED',
  // BMPL-148: the employer/company isTest boundary and delete endpoint.
  'EMPLOYER_TEST_MODE_CHANGED',
  'EMPLOYER_PROFILE_DELETED',
  'JOB_SEEKER_PROFILE_UPSERTED',
  'JOB_CATEGORY_MANAGED',
  'JOB_CREATED',
  'JOB_UPDATED',
  'JOB_SUBMITTED',
  'JOB_MODERATED',
  'JOB_PUBLISHED',
  'JOB_CLOSED',
  'JOB_ARCHIVED',
  'JOB_APPLICATION_SUBMITTED',
  'JOB_APPLICATION_STATUS_CHANGED',
  'JOB_APPLICATION_WITHDRAWN',
  'JOB_INTERVIEW_SCHEDULED',
  'JOB_INTERVIEW_UPDATED',
  'JOB_REPORTED',
  'JOB_REPORT_RESOLVED',
  // ---- Marketing & Business Promotion (Phase 6 · M26) ----
  'PROMOTION_CREATED',
  'PROMOTION_UPDATED',
  'PROMOTION_SUBMITTED',
  'PROMOTION_MODERATED',
  'PROMOTION_PUBLISHED',
  'PROMOTION_STATUS_CHANGED',
  'PROMOTION_REPORTED',
  'PROMOTION_REPORT_RESOLVED',
  'CAMPAIGN_CREATED',
  'CAMPAIGN_UPDATED',
  'CAMPAIGN_STATUS_CHANGED',
  'COUPON_CREATED',
  'COUPON_UPDATED',
  'COUPON_STATUS_CHANGED',
  'COUPON_REDEEMED',
  // ---- Vendor fulfilment + automatic dispatch (M26.3) ----
  'VENDOR_ORDER_PREPARING',
  'VENDOR_ORDER_READY_FOR_DISPATCH',
  'DELIVERY_AUTO_ASSIGNED',
  'DELIVERY_OFFER_EXPIRED',
  'DELIVERY_DISPATCH_EXHAUSTED',
  'DELIVERY_DISPATCH_DEFERRED',
  // ---- Multi-leg logistics ----
  'LOGISTICS_HUB_CREATED',
  'LOGISTICS_HUB_UPDATED',
  'LOGISTICS_ROUTE_CREATED',
  'LOGISTICS_ROUTE_UPDATED',
  'COURIER_LANE_CREATED',
  'COURIER_LANE_UPDATED',
  'SHIPMENT_CREATED',
  'SHIPMENT_CANCELLED',
  'SHIPMENT_AVAILABILITY_WINDOWS_SET',
  'SHIPMENT_LEG_STARTED',
  'SHIPMENT_LEG_DEPARTED',
  'SHIPMENT_LEG_ARRIVED',
  'SHIPMENT_LEG_HANDOFF',
  'SHIPMENT_LEG_HANDOFF_PIN_FAILED',
  'SHIPMENT_LEG_EXCEPTION',
  'SHIPMENT_HANDOFF_PIN_REVEALED',
  'SHIPMENT_LINE_HAUL_CODE_REVEALED',
  'SHIPMENT_DELIVERY_CODE_EMAIL_REQUESTED',
  'SHIPMENT_COLLECTION_CODE_REVEALED',
  'SHIPMENT_COLLECTION_CODE_EMAIL_REQUESTED',
  'SHIPMENT_COLLECTION_READY_EMAIL_SENT',
  'SHIPMENT_LEG_OFFERED',
  'SHIPMENT_LEG_OFFER_EXPIRED',
  'SHIPMENT_LEG_DISPATCH_EXHAUSTED',
  'SHIPMENT_LEG_DISPATCH_UNAVAILABLE',
  'SHIPMENT_LEG_DISPATCH_DEFERRED',
  'SHIPMENT_LEG_SWEEP_FAILED',
  'SHIPMENT_LEG_ACCEPTED',
  'SHIPMENT_LEG_DECLINED',
  'SHIPMENT_LEG_PICKED_UP',
  'SHIPMENT_LEG_IN_TRANSIT',
  'SHIPMENT_LEG_ARRIVING',
  'SHIPMENT_LEG_DRIVER_ASSIGNED',
  // Carrier organizations (BMPL-137). One value per decision surface; the verb
  // (set/clear, add/end) travels in previousValue/newValue — the
  // PASSENGER_AFFILIATION_CHANGED precedent.
  'SHIPMENT_LEG_OPERATOR_ASSIGNED',
  'SHIPPING_PROVIDER_MEMBER_CHANGED',
  // MDF-COURIER D1/D5: every ShippingProviderStatus transition.
  'SHIPPING_PROVIDER_STATUS_CHANGED',
  // MDF-758: the admin-set-only test-mode repair for a carrier organization —
  // same precedent as DRIVER_TEST_MODE_CHANGED / PASSENGER_PROVIDER_TEST_MODE_CHANGED.
  'SHIPPING_PROVIDER_TEST_MODE_CHANGED',
  // MDF-COURIER D3: mutual consent on an assigned LINE_HAUL leg.
  'SHIPMENT_LEG_OPERATOR_ACCEPTED',
  'SHIPMENT_LEG_OPERATOR_REJECTED',
  // MDF-COURIER self-service scope: a carrier claiming/releasing an
  // existing, unassigned LogisticsRoute.
  'LOGISTICS_ROUTE_OPERATOR_CHANGED',
  // BMPL-186: route schedule surface (weekly pattern, date exceptions).
  'ROUTE_SCHEDULE_CHANGED',
  // BMPL-263: hub hours surface (weekly pattern, date exceptions) — same
  // shape as ROUTE_SCHEDULE_CHANGED immediately above.
  'HUB_HOURS_CHANGED',
  // ---- Wallet activation ----
  'WALLET_TOPUP_POSTED',
  // One action for the wallet lock/unlock fraud control — direction and
  // reason travel in previousValue/newValue (the status-changed precedent).
  'WALLET_ACCOUNT_STATUS_CHANGED',
  'WALLET_TEST_FUNDING_GRANTED',
  // Simulation money a person issued to their own wallet during UAT. Kept
  // distinct from WALLET_TEST_FUNDING_GRANTED (an administrator granting it to
  // somebody) so the two are never confused when reading the trail back.
  'WALLET_SELF_SERVICE_TEST_FUNDING_GRANTED',
  // Financial activation control (real-money gate).
  'WALLET_MONEY_MOVEMENT_REFUSED',
  'FINANCIAL_ACTIVATION_CHANGED',
  'USER_TEST_FLAG_CHANGED',
  // ---- Profile pictures ----
  'AVATAR_SUBMITTED',
  'AVATAR_AUTO_APPROVED',
  'AVATAR_AUTO_REJECTED',
  'AVATAR_APPROVED',
  'AVATAR_REJECTED',
  'AVATAR_REMOVED',
  // ---- Passenger transportation (admin oversight hooks) ----
  'PASSENGER_ROUTE_CREATED',
  'PASSENGER_ROUTE_UPDATED',
  'PASSENGER_VEHICLE_APPROVED',
  'PASSENGER_VEHICLE_REJECTED',
  'PASSENGER_TRIP_CANCELLED',
  // The admin-set-only simulation flags, security relevant exactly as the
  // vendor and delivery-driver equivalents above.
  'PASSENGER_DRIVER_TEST_MODE_CHANGED',
  'PASSENGER_PROVIDER_TEST_MODE_CHANGED',
  // Publishing a departure names who typed it in — an admin acting for an
  // operator must be distinguishable from the operator themselves.
  'PASSENGER_TRIP_CREATED',
  // The booking/movement lifecycle (S3): confirmation is when seats are held,
  // cancellation carries the party attribution a future policy will need,
  // assignment names the human who staffed the departure, completion closes it.
  'PASSENGER_BOOKING_CONFIRMED',
  'PASSENGER_BOOKING_CANCELLED',
  'PASSENGER_TRIP_ASSIGNED',
  'PASSENGER_TRIP_COMPLETED',
  // Fleet affiliation: one action for the whole consent lifecycle
  // (invited / requested / accepted / declined / withdrawn / ended, carried in
  // newValue.event) — the PROPERTY_ASSIGNMENT_CHANGED precedent.
  'PASSENGER_AFFILIATION_CHANGED',
  // The way back out of a leg EXCEPTION: one action for both resolutions
  // (resume in place / release the driver and re-queue), the chosen resolution
  // carried in newValue — the PASSENGER_AFFILIATION_CHANGED precedent of one
  // code per lifecycle rather than one per verb.
  'SHIPMENT_LEG_EXCEPTION_RESOLVED',
  // MDF-1074: a leg stranded because its OWN shipment was already resolved
  // another way (returned/rerouted) -- resolveException refuses both of its
  // resolutions here by design, so this is a deliberately separate, narrower
  // action: release the driver assignment nothing will ever dispatch again,
  // never touch status/exceptionAt/exceptionReason.
  'SHIPMENT_LEG_STRANDED_RECOVERED',
  // A recipient account deliberately claimed a shipment via its tracking
  // token. Holding the token only ever authorised reading trackPublic(); this
  // is the one action that turns that into an actual account link.
  'SHIPMENT_RECIPIENT_LINKED',
  // An authenticated account attempted to claim a shipment but its own
  // email/phone did not match what the sender typed for the recipient —
  // the SHIPMENT_LEG_HANDOFF_PIN_FAILED precedent, applied to a claim
  // instead of a handoff code. Recorded on every failed attempt, same as
  // that one, so the rate limit has an audit trail behind it.
  'SHIPMENT_RECIPIENT_CLAIM_FAILED',
  // BMPL-346: a carrier (their own leg) or staff recorded, or corrected, a
  // real scheduled departure/arrival for a LINE_HAUL leg — the only writer
  // for ShipmentLeg.scheduledDepartureAt/scheduledArrivalAt. Its own value
  // rather than reusing SHIPMENT_LEG_DEPARTED, which is the leg ACTUALLY
  // departing (departedAt, custody, status) — a different fact entirely.
  'SHIPMENT_LEG_SCHEDULED',
  // BMPL-183/343: a post-custody return-to-sender was booked as a new
  // transport charge (owner ruling) — a wholly new Shipment, priced,
  // confirmed and paid, never a reversal of the original charge. newValue
  // carries both shipment ids and the return's own price.
  'SHIPMENT_RETURN_INITIATED',
  // The mirror image of the ruling's own fence: no valid configured price
  // could be calculated for the reversed route, so the return stays PENDING
  // or MANUAL rather than guessing one — a supported outcome, not an error
  // swallowed silently. Nothing is charged and no shipment is created.
  'SHIPMENT_RETURN_PENDING_MANUAL',
  // BMPL-343: a reroute booked and charged through the same confirm-then-pay
  // flow as a return, to a NEW destination the operator supplied rather than
  // back to the sender. newValue carries both shipment ids, the reroute's
  // own price, and whether it increased what the customer had already paid.
  'SHIPMENT_REROUTE_INITIATED',
  // Same fence as SHIPMENT_RETURN_PENDING_MANUAL, for the redirected route:
  // no valid configured price, so the reroute stays PENDING/MANUAL rather
  // than guessing one. Nothing is charged and no shipment is created.
  'SHIPMENT_REROUTE_PENDING_MANUAL',
  // BMPL-375, owner ruling: staff action alone must never authorize a wallet
  // charge, so a priceable return/charge-increasing reroute now PREPARES —
  // writes a ShipmentRoutingProposal, charges nobody — distinct from
  // INITIATED, which fires only once the paying customer has confirmed (or,
  // for a non-charge-increasing reroute, immediately, since there is
  // nothing to consent to).
  'SHIPMENT_RETURN_PREPARED',
  'SHIPMENT_REROUTE_PREPARED',
  // ---- Terminal Operations (TERM-3) ----
  'TERMINAL_COMPANY_CREATED',
  'TERMINAL_COMPANY_LOCATION_ADDED',
  'TERMINAL_COMPANY_LOCATION_REMOVED',
  'TERMINAL_COMPANY_MEMBER_INVITED',
  'TERMINAL_COMPANY_INVITE_REVOKED',
  'TERMINAL_COMPANY_INVITE_ACCEPTED',
  'TERMINAL_COMPANY_MEMBER_ENDED',
  // ---- Terminal Operations, slice 1 close-out (TERM-6) ----
  'TERMINAL_COMPANY_UPDATED',
  'TERMINAL_COMPANY_MEMBER_REACTIVATED',
  'TERMINAL_COMPANY_MEMBER_LOCATION_GRANTED',
  'TERMINAL_COMPANY_MEMBER_LOCATION_REVOKED',
  // ---- Terminal Operations, manager-run staff management (TERM-STAFF-API) ----
  // A manager-run role change (MANAGER<->OPERATOR) on an already-ACTIVE
  // member — the one operation admin's own door never needed. Same
  // one-action-per-lifecycle shape as SHIPPING_PROVIDER_MEMBER_CHANGED/
  // PASSENGER_AFFILIATION_CHANGED; the verb travels in newValue.
  'TERMINAL_COMPANY_MEMBER_ROLE_CHANGED',
  // MDF-923: the authenticated change-password route. Distinct from
  // PASSWORD_RESET — that one is the unauthenticated, mailed-token flow;
  // this one requires an already-live session AND the current password.
  'PASSWORD_CHANGED',
  // MDF-924: self-service account deletion — self-initiated, anonymizes
  // the row, permanent. Kept separate from USER_SUSPENDED/USER_RESTORED,
  // which are admin-initiated and reversible.
  'USER_ACCOUNT_DELETED',
  // MDF-951: "sign out everywhere else" (SessionService.
  // revokeOthersForUser) is a BULK security action — every OTHER live
  // session ends in one call — unlike LOGOUT (one device, unaudited) or
  // revoking a single named session (one device, by id).
  'SESSIONS_REVOKED_OTHERS',
  // ---- Dispatch (ADMIN-PINS-NO-AUDIT) ----
  // GET admin/deliveries/:id/pins previously wrote no audit row at all.
  // Mirrors the shipment side's SHIPMENT_HANDOFF_PIN_REVEALED — records the
  // actor, the delivery, and the fact of the reveal, never the PIN itself.
  'DELIVERY_PINS_REVEALED',
  // ---- Terminal lookup-by-code (EDW-P2 / MDF-1173) ----
  // The "lead with the code" lookup: identifying a parcel by its handoff
  // code alone, before any leg is known. Zero state change on a hit or a
  // miss, so this audit row is the only trace the attempt ever leaves.
  // Never carries the submitted code itself — only the actor, the hubs
  // searched and the outcome shape.
  'SHIPMENT_HANDOFF_CODE_LOOKUP',
  // ---- Terminal-initiated collection unlock REQUEST (MDF-718) ----
  // A terminal company's own MANAGER asking an admin to unlock a locked
  // collection — distinct from SHIPMENT_LEG_EXCEPTION_RESOLVED, reused for
  // the unlock ITSELF (still logistics.operate admin-only). Keeping "who
  // asked and why" as its own action keeps a request distinguishable from
  // the grant it led to.
  'SHIPMENT_COLLECTION_UNLOCK_REQUESTED',
  // ---- Recipient-contact self-service recovery (Edward: delivery-code dead end) ----
  // The sender corrected or added the recipient's name/phone/email on an
  // existing shipment — the only fix available for a shipment booked with
  // no destinationEmail, which SHIPMENT_DELIVERY_CODE_EMAIL_REQUESTED /
  // SHIPMENT_COLLECTION_CODE_EMAIL_REQUESTED depend on to reach an unlinked
  // recipient at all. Never carries handoffPin/collectionPin.
  'SHIPMENT_RECIPIENT_CONTACT_UPDATED',
] as const;

export type AuditAction = (typeof AUDIT_ACTIONS)[number];
