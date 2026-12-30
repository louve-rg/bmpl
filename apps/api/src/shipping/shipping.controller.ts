import { BadRequestException, Body, Controller, Delete, Get, Headers, Param, Patch, Post, Put, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import {
  assignShipmentLegSchema,
  cancelShipmentSchema,
  collectShipmentSchema,
  createCourierLaneSchema,
  createHubSchema,
  createRouteSchema,
  createShipmentSchema,
  legDepartSchema,
  legExceptionSchema,
  legHandoffSchema,
  legReleaseToCourierSchema,
  legScheduleSchema,
  reassignShipmentLegSchema,
  addHubHoursExceptionSchema,
  addProviderMemberSchema,
  addRouteScheduleExceptionSchema,
  claimRouteOperatorSchema,
  legOperatorRejectSchema,
  previewRerouteSchema,
  providerStatusOptionalNoteSchema,
  providerStatusRequiredReasonSchema,
  recoverStrandedLegSchema,
  rerouteSchema,
  resolveLegExceptionSchema,
  returnToSenderSchema,
  revealCollectionCodeSchema,
  revealDeliveryCodeSchema,
  setAvailabilityWindowsSchema,
  setHubWeeklyHoursSchema,
  setLegOperatorSchema,
  setRouteWeeklyScheduleSchema,
  shippingProviderProfileSchema,
  shippingProviderProfileUpdateSchema,
  shipmentListSchema,
  shipmentQuoteSchema,
  testModeSchema,
  unlockShipmentCollectionSchema,
  updateCourierLaneSchema,
  updateHubSchema,
  updateRecipientContactSchema,
  updateRouteSchema,
  type AssignShipmentLegInput,
  type CancelShipmentInput,
  type ClaimRouteOperatorInput,
  type CollectShipmentInput,
  type CreateCourierLaneInput,
  type CreateHubInput,
  type CreateRouteInput,
  type CreateShipmentInput,
  type LegDepartInput,
  type LegExceptionInput,
  type LegHandoffInput,
  type LegReleaseToCourierInput,
  type LegOperatorRejectInput,
  type LegScheduleInput,
  type ReassignShipmentLegInput,
  type AddHubHoursExceptionInput,
  type AddProviderMemberInput,
  type AddRouteScheduleExceptionInput,
  type PreviewRerouteInput,
  type ProviderStatusOptionalNoteInput,
  type ProviderStatusRequiredReasonInput,
  type RecoverStrandedLegInput,
  type RerouteInput,
  type ResolveLegExceptionInput,
  type ReturnToSenderInput,
  type RevealCollectionCodeInput,
  type RevealDeliveryCodeInput,
  type SetAvailabilityWindowsInput,
  type SetHubWeeklyHoursInput,
  type SetLegOperatorInput,
  type SetRouteWeeklyScheduleInput,
  type ShippingProviderProfileInput,
  type ShippingProviderProfileUpdateInput,
  type ShipmentListInput,
  type ShipmentQuoteInput,
  type TestModeInput,
  type UnlockShipmentCollectionInput,
  type UpdateCourierLaneInput,
  type UpdateHubInput,
  type UpdateRecipientContactInput,
  type UpdateRouteInput,
} from '@bmpl/validation';
import { ZodBody } from '../common/zod-validation.pipe';
import { CurrentUser, Public, RequirePermission, Roles } from '../common/decorators';
import { StrictThrottle } from '../throttling/throttle.decorators';
import type { AuthContext } from '../common/auth-context';
import { LogisticsNetworkService } from './logistics-network.service';
import { ShippingProviderService } from './shipping-provider.service';
import { ShipmentDispatchService } from './shipment-dispatch.service';
import { ShipmentService } from './shipment.service';
import { PrismaService } from '../prisma/prisma.service';
import { MessagingService } from '../messaging/messaging.service';

/**
 * The public terminal list.
 *
 * Its own controller on purpose: the class-level `@Roles('CUSTOMER')` below wins
 * over a method-level `@Public()`, so a route that really is public cannot live
 * inside a role-gated controller. Somebody comparing shipping options should not
 * have to sign up first.
 */
@Public()
@Controller('shipping/hubs')
export class ShippingHubsController {
  constructor(private readonly network: LogisticsNetworkService) {}

  @Get()
  list() {
    return this.network.publicHubs();
  }
}

/**
 * Which transport modes the network can actually offer.
 *
 * Public and separate from the hub list because the booking form needs it
 * before a customer has chosen anything.
 */
@Public()
@Controller('shipping/modes')
export class ShippingModesController {
  constructor(private readonly network: LogisticsNetworkService) {}

  @Get()
  list() {
    return this.network.availableModes();
  }
}

/**
 * The recipient's public tracking view (BML's "where is my parcel" link).
 *
 * Its own controller for the same reason the hub list has one: a genuinely
 * public route cannot live inside the role-gated customer controller. The
 * token in the path IS the authorisation — a high-entropy capability minted at
 * booking — so the guard here is the strict throttle plus the service's one
 * fixed 404 for every miss: rate-limited guessing that cannot distinguish
 * "wrong token" from "no such shipment" enumerates nothing.
 */
@Public()
@Controller('shipping/track')
export class ShippingTrackController {
  constructor(private readonly shipments: ShipmentService) {}

  @StrictThrottle()
  @Get(':token')
  track(@Param('token') token: string) {
    return this.shipments.trackPublic(token);
  }
}

/**
 * Claiming a shipment as its recipient (recipient account linking).
 *
 * A SEPARATE controller from `ShippingTrackController` above, on the same
 * `shipping/track` prefix, precisely so it does NOT inherit that controller's
 * `@Public()` — the pattern `ShippingProviderProfileController` /
 * `ShippingProviderLegsController` already use for two different guards on
 * one prefix. Holding the token proves you may read `trackPublic`; it must
 * never also mean you may attach an account to the shipment, so claiming
 * requires a genuine signed-in session. No `@Roles(...)` — the recipient is
 * whoever the parcel is going to, who may hold no BML role at all (a driver,
 * a vendor, someone who only ever signed up to receive one parcel), so any
 * authenticated account is the audience.
 */
@Controller('shipping/track')
export class ShippingClaimController {
  constructor(private readonly shipments: ShipmentService) {}

  @StrictThrottle()
  @Post(':token/claim')
  claim(@CurrentUser() u: AuthContext, @Param('token') token: string) {
    return this.shipments.claimAsRecipient(token, u.userId);
  }
}

/**
 * CLOSE-2, unlinked-recipient path: the delivery code, without a BML
 * account. A SEPARATE controller from `ShippingTrackController` /
 * `ShippingClaimController` above, on the same `shipping/track` prefix, for
 * the identical reason those two are already split — holding the token
 * proves possession of the link (Ruling 12), never identity, so it may
 * trigger an email to the shipment's OWN on-file address but must never
 * itself reveal the code. See ShipmentService.requestDeliveryCodeEmail /
 * revealDeliveryCode for the full two-step reasoning and the no-oracle
 * response shape.
 *
 * MDF-709: the collection-code pair below is the exact same shape, for a
 * shipment that ends at a hub instead of a door — same controller, same
 * `@Public()`/throttle, because the authorization story (holding the link
 * proves possession, never identity) is identical; only which code and
 * which token columns differ, entirely inside ShipmentService.
 */
@Public()
@Controller('shipping/track')
export class ShippingDeliveryCodeController {
  constructor(private readonly shipments: ShipmentService) {}

  @StrictThrottle()
  @Post(':token/delivery-code/request')
  request(@Param('token') token: string) {
    return this.shipments.requestDeliveryCodeEmail(token);
  }

  @StrictThrottle()
  @Post(':token/delivery-code/reveal')
  reveal(@Param('token') token: string, @Body(ZodBody(revealDeliveryCodeSchema)) dto: RevealDeliveryCodeInput) {
    return this.shipments.revealDeliveryCode(token, dto.revealToken);
  }

  @StrictThrottle()
  @Post(':token/collection-code/request')
  requestCollectionCode(@Param('token') token: string) {
    return this.shipments.requestCollectionCodeEmail(token);
  }

  @StrictThrottle()
  @Post(':token/collection-code/reveal')
  revealCollectionCode(@Param('token') token: string, @Body(ZodBody(revealCollectionCodeSchema)) dto: RevealCollectionCodeInput) {
    return this.shipments.revealCollectionCode(token, dto.revealToken);
  }
}

/**
 * The recipient's own account view of an incoming shipment (recipient
 * account linking).
 *
 * Not gated on `@Roles('CUSTOMER')`, for the same reason the claim endpoint
 * above is not: the recipient is not necessarily the customer, and account
 * creation stays optional either way. Deliberately reuses the exact
 * allowlist `trackPublic` already returns — linking an account changes WHERE
 * the shipment can be read from, never WHAT is in it. Widening this to the
 * full sender-facing payload (money, parcel description, sender identity) is
 * a separate, larger decision this card does not make.
 */
@Controller('shipping/incoming')
export class ShipmentRecipientController {
  constructor(
    private readonly shipments: ShipmentService,
    private readonly messaging: MessagingService,
  ) {}

  @Get()
  mine(@CurrentUser() u: AuthContext) {
    return this.shipments.listIncoming(u.userId);
  }

  @Get(':reference')
  one(@CurrentUser() u: AuthContext, @Param('reference') reference: string) {
    return this.shipments.trackAsRecipient(reference, u.userId);
  }

  /**
   * Edward requirement 11: a linked recipient's own delivery availability
   * window — read-only. The write side is the PUT below; both are scoped to
   * the RECIPIENT role only inside ShipmentService, never the sender's.
   */
  @Get(':reference/availability-window')
  myWindow(@CurrentUser() u: AuthContext, @Param('reference') reference: string) {
    return this.shipments.recipientAvailabilityWindow(reference, u.userId);
  }

  /**
   * CLOSE-2: a genuinely linked recipient's own delivery (handoff) code —
   * see ShipmentService.recipientDeliveryCode for the full authorization and
   * reveal-rule reasoning. Never reached by token alone; `@CurrentUser()`
   * requires a real signed-in session already scoped to `recipientUserId`.
   */
  @Get(':reference/delivery-code')
  myDeliveryCode(@CurrentUser() u: AuthContext, @Param('reference') reference: string) {
    return this.shipments.recipientDeliveryCode(reference, u.userId);
  }

  /**
   * MDF-709: the collection-code counterpart to `myDeliveryCode` above —
   * see ShipmentService.recipientCollectionCode for the full authorization
   * and reveal-rule reasoning. Same "never reached by token alone" guard:
   * `@CurrentUser()` requires a real signed-in session already scoped to
   * `recipientUserId`.
   */
  @Get(':reference/collection-code')
  myCollectionCode(@CurrentUser() u: AuthContext, @Param('reference') reference: string) {
    return this.shipments.recipientCollectionCode(reference, u.userId);
  }

  /**
   * Edward requirement 11: a linked recipient sets or clears their OWN
   * delivery availability window — never the sender's. Same replace-all
   * body shape as the sender's own `PUT /shipping/:id/availability-windows`
   * below; the real authorization (genuinely linked, and which role this
   * caller may touch) lives entirely in ShipmentService.setAvailabilityWindows,
   * reached here by reference since a recipient does not know the shipment's
   * internal id.
   */
  @Put(':reference/availability-window')
  setMyWindow(
    @CurrentUser() u: AuthContext,
    @Param('reference') reference: string,
    @Body(ZodBody(setAvailabilityWindowsSchema)) dto: SetAvailabilityWindowsInput,
  ) {
    return this.shipments.setRecipientAvailabilityWindows(reference, dto, { userId: u.userId });
  }

  /**
   * BMPL-359: a linked recipient's own entry point into the existing per-leg
   * CUSTOMER_DRIVER conversation with whichever driver currently has their
   * parcel — reached by reference like every other route on this controller,
   * since a recipient does not know the shipment's internal leg id. The
   * authorization and conversation-materialization both live in
   * MessagingService.openShipmentLegForRecipient; this route is just the
   * recipient-facing door into it, same shape as every other action here.
   */
  /**
   * The conversation id for the courier, if one is open — a pure read, for the
   * recipient's own page to decide whether to offer the entry point at all.
   * Authenticated session user only: holding the tracking token grants nothing
   * here, by construction, since this route takes no token parameter.
   */
  @Get(':reference/courier-conversation')
  courierConversation(@CurrentUser() u: AuthContext, @Param('reference') reference: string) {
    return this.messaging.courierConversationIdForRecipient({ userId: u.userId, status: u.status, sessionId: u.sessionId, permissions: u.permissions }, reference);
  }

  @Post(':reference/courier-conversation')
  openCourierConversation(@CurrentUser() u: AuthContext, @Param('reference') reference: string) {
    return this.messaging.openShipmentLegForRecipient({ userId: u.userId, status: u.status, sessionId: u.sessionId, permissions: u.permissions }, reference);
  }
}

/**
 * Customer-facing shipping.
 *
 * Quoting is deliberately a POST rather than a GET: the body carries two
 * addresses, and addresses do not belong in a URL that lands in an access log.
 */
@Roles('CUSTOMER')
@Controller('shipping')
export class ShippingController {
  constructor(
    private readonly shipments: ShipmentService,
    private readonly network: LogisticsNetworkService,
    private readonly prisma: PrismaService,
  ) {}

  /** What the whole journey would cost and how it would go. Nothing is created. */
  @StrictThrottle()
  @Post('quote')
  async quote(@CurrentUser() u: AuthContext, @Body(ZodBody(shipmentQuoteSchema)) dto: ShipmentQuoteInput) {
    // Quoting uses the same simulation boundary booking does, so a test account
    // is quoted over the simulation network and priced by the simulation rate —
    // and a real customer never sees either.
    const me = await this.prisma.user.findUnique({ where: { id: u.userId }, select: { isTest: true } });
    return this.shipments.quote(dto, { isTest: me?.isTest ?? false });
  }

  /**
   * The hub picker, scoped to the signed-in caller's own side
   * (TERM-SIM-NETWORK-INVISIBLE). `GET /shipping/hubs` is the anonymous,
   * real-only list and stays that way; this is the one the booking form
   * should use once signed in, so a test account can actually pick a hub
   * that its own quote/booking can reach. `isTest` is read from the caller's
   * own account here, exactly like `quote` above — never a query param.
   */
  @Get('hubs/mine')
  async hubsForMe(@CurrentUser() u: AuthContext) {
    const me = await this.prisma.user.findUnique({ where: { id: u.userId }, select: { isTest: true } });
    return this.network.hubsForAccount(me?.isTest ?? false);
  }

  /** Same scoping as `hubsForMe` above, for transport modes. */
  @Get('modes/mine')
  async modesForMe(@CurrentUser() u: AuthContext) {
    const me = await this.prisma.user.findUnique({ where: { id: u.userId }, select: { isTest: true } });
    return this.network.availableModes({ isTest: me?.isTest ?? false });
  }

  @StrictThrottle()
  @Post()
  create(
    @CurrentUser() u: AuthContext,
    @Body(ZodBody(createShipmentSchema)) dto: CreateShipmentInput,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    return this.shipments.create(u.userId, dto, undefined, idempotencyKey?.trim() || undefined);
  }

  @Get()
  mine(@CurrentUser() u: AuthContext) {
    return this.shipments.listMine(u.userId);
  }

  /** Tracking by reference. A customer only ever resolves their own. */
  @Get(':reference')
  track(@CurrentUser() u: AuthContext, @Param('reference') reference: string) {
    return this.shipments.track(reference, { userId: u.userId, isStaff: false });
  }

  /**
   * Edward-reported dead end, recovery path: the sender's own way to add or
   * correct the recipient's name/phone/email on an existing shipment — see
   * ShipmentService.updateRecipientContact for the full reasoning, the
   * self-redirect guard and why this never widens what the sender can see.
   * Reached by reference, like `track` above, not the internal id.
   */
  @Patch(':reference/recipient-contact')
  updateRecipientContact(
    @CurrentUser() u: AuthContext,
    @Param('reference') reference: string,
    @Body(ZodBody(updateRecipientContactSchema)) dto: UpdateRecipientContactInput,
  ) {
    return this.shipments.updateRecipientContact(reference, u.userId, dto);
  }

  @Post(':id/cancel')
  cancel(@CurrentUser() u: AuthContext, @Param('id') id: string, @Body(ZodBody(cancelShipmentSchema)) dto: CancelShipmentInput) {
    return this.shipments.cancel(id, dto, { userId: u.userId, isStaff: false });
  }

  /**
   * BMPL-375: the price staff has PREPARED (a return, or a charge-increasing
   * reroute) — recomputed fresh, never the number stored at prepare time.
   * Ownership is enforced inside the service, the same self-scoped-query
   * discipline every other route on this controller already follows.
   */
  @Get(':id/routing-proposal')
  routingProposal(@CurrentUser() u: AuthContext, @Param('id') id: string) {
    return this.shipments.routingProposalForCustomer(id, u.userId);
  }

  /**
   * THE CONFIRMATION — owner ruling (BMPL-375): staff action alone must
   * never authorize a wallet charge, so this is the only call that may
   * actually book and charge the return/reroute staff prepared, and only
   * the shipment's own customer may make it.
   */
  @Post(':id/routing-proposal/confirm')
  confirmRoutingProposal(@CurrentUser() u: AuthContext, @Param('id') id: string) {
    return this.shipments.confirmRouting(id, u.userId);
  }

  /**
   * BMPL-285: the sender's own write surface for pickup/delivery
   * availability windows — replace-all, same shape as the admin hub-hours
   * PUT. By id, since the sender's own shipment view already carries it.
   * A linked recipient uses the separate by-reference routes on
   * ShipmentRecipientController above instead, and may only touch their own
   * RECIPIENT-role window — see ShipmentService.setAvailabilityWindows for
   * the whole authorization rule.
   */
  @Put(':id/availability-windows')
  setAvailabilityWindows(
    @CurrentUser() u: AuthContext,
    @Param('id') id: string,
    @Body(ZodBody(setAvailabilityWindowsSchema)) dto: SetAvailabilityWindowsInput,
  ) {
    return this.shipments.setAvailabilityWindows(id, dto, { userId: u.userId });
  }
}

/**
 * Operating the network.
 *
 * Line-haul legs are flown and sailed by carriers BML does not employ, so there
 * is no driver app to transition them — an operator confirms what the carrier
 * did. Everything here is permission-gated and audited.
 */
@Controller('admin/logistics')
export class AdminLogisticsController {
  constructor(
    private readonly shipments: ShipmentService,
    private readonly network: LogisticsNetworkService,
    private readonly legDispatch: ShipmentDispatchService,
    private readonly providers: ShippingProviderService,
  ) {}

  /* ---- carrier organizations (BMPL-137) ---- */

  /** The carrier directory: pick an operator for a route or leg, see its staff count. */
  @RequirePermission('logistics.read')
  @Get('providers')
  listProviders() {
    return this.providers.listProviders();
  }

  /** MDF-500: the roster a console needs before showing an add/end member
   *  control — same permission as those writes (see `listMembers`'s own
   *  doc comment for why `logistics.manage`, not `logistics.read`). */
  @RequirePermission('logistics.manage')
  @Get('providers/:id/members')
  listMembers(@Param('id') id: string) {
    return this.providers.listMembers(id);
  }

  /**
   * Add (or reactivate) a member of a carrier organization. logistics.manage —
   * granting a person the ability to act for a carrier is network
   * configuration, the same job as deciding which carrier runs a route.
   */
  @RequirePermission('logistics.manage')
  @Post('providers/:id/members')
  addMember(@CurrentUser() u: AuthContext, @Param('id') id: string, @Body(ZodBody(addProviderMemberSchema)) dto: AddProviderMemberInput) {
    return this.providers.addMember(u.userId, id, dto);
  }

  @RequirePermission('logistics.manage')
  @Post('providers/:id/members/:userId/end')
  endMember(@CurrentUser() u: AuthContext, @Param('id') id: string, @Param('userId') userId: string) {
    return this.providers.endMember(u.userId, id, userId);
  }

  /**
   * MDF-758: the admin-set-only simulation flag, repairable — the shipping
   * counterpart to `admin/passengers/providers/:id/test-mode`. logistics.manage,
   * the same tier as the member/status writes above: correcting which side
   * of the simulation boundary an organization sits on is network
   * configuration, not day-to-day leg work.
   */
  @RequirePermission('logistics.manage')
  @Patch('providers/:id/test-mode')
  setProviderTestMode(@CurrentUser() u: AuthContext, @Param('id') id: string, @Body(ZodBody(testModeSchema)) b: TestModeInput) {
    return this.providers.setProviderTestMode(u.userId, id, b.isTest, b.reason);
  }

  /**
   * Set (or clear, with null) the carrier organization operating a transport
   * leg. logistics.operate, same as working the leg by hand: choosing who runs
   * a leg and running it are the same operator's job. The service validates
   * the org (active, approved, simulation flag matching the shipment's).
   */
  @RequirePermission('logistics.operate')
  @Post('legs/:id/operator')
  setOperator(@CurrentUser() u: AuthContext, @Param('id') id: string, @Body(ZodBody(setLegOperatorSchema)) dto: SetLegOperatorInput) {
    return this.providers.setLegOperator(id, dto, u.userId);
  }

  /**
   * D4 — the read-only "why is this carrier ineligible" preview, mirroring
   * `GET legs/:id/eligible-drivers`'s own place in this controller.
   * logistics.operate, same gate as the write it previews: this is the
   * check an admin runs immediately before setOperator above.
   */
  @RequirePermission('logistics.operate')
  @Get('legs/:id/eligible-operators')
  eligibleOperators(@Param('id') id: string) {
    return this.providers.eligibleOperatorsForLeg(id);
  }

  /* ---- carrier operational status lifecycle (MDF-COURIER D1/D5) ---- */
  //
  // logistics.manage, not logistics.operate: deciding whether an ORG may
  // take work at all is network configuration (the same bucket adding a
  // member or assigning a route operator already sits in), not running a
  // leg by hand.

  @RequirePermission('logistics.manage')
  @Post('providers/:id/approve')
  approveProvider(@CurrentUser() u: AuthContext, @Param('id') id: string, @Body(ZodBody(providerStatusOptionalNoteSchema)) dto: ProviderStatusOptionalNoteInput) {
    return this.providers.approveProvider(u.userId, id, dto.reason);
  }

  @RequirePermission('logistics.manage')
  @Post('providers/:id/reject')
  rejectProvider(@CurrentUser() u: AuthContext, @Param('id') id: string, @Body(ZodBody(providerStatusRequiredReasonSchema)) dto: ProviderStatusRequiredReasonInput) {
    return this.providers.rejectProvider(u.userId, id, dto.reason);
  }

  @RequirePermission('logistics.manage')
  @Post('providers/:id/suspend')
  suspendProvider(@CurrentUser() u: AuthContext, @Param('id') id: string, @Body(ZodBody(providerStatusRequiredReasonSchema)) dto: ProviderStatusRequiredReasonInput) {
    return this.providers.suspendProvider(u.userId, id, dto.reason);
  }

  /**
   * MDF-500/MDF-524, god's ruling (2026-11-04): an ordinary administrative
   * suspension must be LIFTABLE, with a required reason and the same audit
   * treatment as suspend/revoke — never a silent flag flip. (Revocation
   * stays terminal; see `reapply` below, the only way a REVOKED org moves
   * again, and even that only reaches PENDING, never APPROVED directly.)
   * `reapply`/`reopen` are unaffected — those are PENDING-for-review paths,
   * not a lift, and stay reason-optional.
   */
  @RequirePermission('logistics.manage')
  @Post('providers/:id/reinstate')
  reinstateProvider(@CurrentUser() u: AuthContext, @Param('id') id: string, @Body(ZodBody(providerStatusRequiredReasonSchema)) dto: ProviderStatusRequiredReasonInput) {
    return this.providers.reinstateProvider(u.userId, id, dto.reason);
  }

  @RequirePermission('logistics.manage')
  @Post('providers/:id/revoke')
  revokeProvider(@CurrentUser() u: AuthContext, @Param('id') id: string, @Body(ZodBody(providerStatusRequiredReasonSchema)) dto: ProviderStatusRequiredReasonInput) {
    return this.providers.revokeProvider(u.userId, id, dto.reason);
  }

  /** Admin re-opens a REJECTED application without waiting for the carrier
   *  to resubmit it themselves (distinct from the carrier's own self-service
   *  resubmit — see ShippingProviderProfileController below). */
  @RequirePermission('logistics.manage')
  @Post('providers/:id/reopen')
  reopenProvider(@CurrentUser() u: AuthContext, @Param('id') id: string, @Body(ZodBody(providerStatusOptionalNoteSchema)) dto: ProviderStatusOptionalNoteInput) {
    return this.providers.reopenProvider(u.userId, id, dto.reason);
  }

  /** REVOKED -> PENDING, admin only, by design (D5's security line) — never
   *  reachable from the carrier's own self-service surface. */
  @RequirePermission('logistics.manage')
  @Post('providers/:id/reapply')
  reapplyProvider(@CurrentUser() u: AuthContext, @Param('id') id: string, @Body(ZodBody(providerStatusOptionalNoteSchema)) dto: ProviderStatusOptionalNoteInput) {
    return this.providers.reapplyProvider(u.userId, id, dto.reason);
  }

  /* ---- the network, as data ---- */

  @RequirePermission('logistics.read')
  @Get('hubs')
  listHubs() {
    return this.network.listHubs();
  }

  /** MDF-1837: visibility only. Custody is changed by terminal staff and the existing overrides, never here. */
  @RequirePermission('logistics.read')
  @Get('hubs/:id/custody')
  hubCustody(@Param('id') id: string) {
    return this.shipments.adminHubCustody(id);
  }

  @RequirePermission('logistics.read')
  @Get('hubs/:id/custody/history')
  hubCustodyHistory(@Param('id') id: string, @Query('cursor') cursor?: string, @Query('limit') limit?: string) {
    return this.shipments.adminHubCustodyHistory(id, { cursor, limit: limit ? Number(limit) : undefined });
  }

  @RequirePermission('logistics.manage')
  @Post('hubs')
  createHub(@CurrentUser() u: AuthContext, @Body(ZodBody(createHubSchema)) dto: CreateHubInput) {
    return this.network.createHub(dto, u.userId);
  }

  @RequirePermission('logistics.manage')
  @Patch('hubs/:id')
  updateHub(@CurrentUser() u: AuthContext, @Param('id') id: string, @Body(ZodBody(updateHubSchema)) dto: UpdateHubInput) {
    return this.network.updateHub(id, dto, u.userId);
  }

  @RequirePermission('logistics.read')
  @Get('routes')
  listRoutes() {
    return this.network.listRoutes();
  }

  @RequirePermission('logistics.manage')
  @Post('routes')
  createRoute(@CurrentUser() u: AuthContext, @Body(ZodBody(createRouteSchema)) dto: CreateRouteInput) {
    return this.network.createRoute(dto, u.userId);
  }

  @RequirePermission('logistics.manage')
  @Patch('routes/:id')
  updateRoute(@CurrentUser() u: AuthContext, @Param('id') id: string, @Body(ZodBody(updateRouteSchema)) dto: UpdateRouteInput) {
    return this.network.updateRoute(id, dto, u.userId);
  }

  /**
   * Whether a route runs on a given day (BMPL-186) — admin acts on ANY route,
   * under the same permissions as the route CRUD immediately above (deciding
   * who runs a route and deciding when it runs are the same job). The
   * carrier's own equivalent is ShippingProviderRoutesController, scoped to
   * routes they operate; both call the SAME LogisticsNetworkService methods.
   */
  @RequirePermission('logistics.read')
  @Get('routes/:id/schedule')
  routeSchedule(@Param('id') id: string) {
    return this.network.routeSchedule(id);
  }

  @RequirePermission('logistics.manage')
  @Put('routes/:id/schedule')
  setRouteSchedule(@CurrentUser() u: AuthContext, @Param('id') id: string, @Body(ZodBody(setRouteWeeklyScheduleSchema)) dto: SetRouteWeeklyScheduleInput) {
    return this.network.setWeeklySchedule(id, dto, u.userId);
  }

  @RequirePermission('logistics.manage')
  @Post('routes/:id/schedule/exceptions')
  addRouteScheduleException(
    @CurrentUser() u: AuthContext,
    @Param('id') id: string,
    @Body(ZodBody(addRouteScheduleExceptionSchema)) dto: AddRouteScheduleExceptionInput,
  ) {
    return this.network.addScheduleException(id, dto, u.userId);
  }

  @RequirePermission('logistics.manage')
  @Delete('routes/:id/schedule/exceptions/:exceptionId')
  removeRouteScheduleException(@CurrentUser() u: AuthContext, @Param('id') id: string, @Param('exceptionId') exceptionId: string) {
    return this.network.removeScheduleException(id, exceptionId, u.userId);
  }

  /**
   * A terminal's structured opening hours and date exceptions (BMPL-260/262/
   * 263). Under logistics.read/logistics.manage — the same permission that
   * already governs hub configuration above, because hub hours are
   * operations configuring a terminal, not a vendor's self-service surface.
   * Read, not just configured: ShipmentDispatchService.dispatchLeg DEFERS a
   * FIRST_MILE leg whose destination hub is closed at the projected arrival
   * instant (BMPL-287) — a dispatch gate, not a display — and the same
   * resolution also feeds the customer-facing terminal picker, an active
   * shipment's journey view, and the admin hours editor's own "right now"
   * status line (#1052).
   */
  @RequirePermission('logistics.read')
  @Get('hubs/:id/hours')
  hubHours(@Param('id') id: string) {
    return this.network.hubHours(id);
  }

  @RequirePermission('logistics.manage')
  @Put('hubs/:id/hours')
  setHubWeeklyHours(@CurrentUser() u: AuthContext, @Param('id') id: string, @Body(ZodBody(setHubWeeklyHoursSchema)) dto: SetHubWeeklyHoursInput) {
    return this.network.setHubWeeklyHours(id, dto, u.userId);
  }

  @RequirePermission('logistics.manage')
  @Post('hubs/:id/hours/exceptions')
  addHubHoursException(
    @CurrentUser() u: AuthContext,
    @Param('id') id: string,
    @Body(ZodBody(addHubHoursExceptionSchema)) dto: AddHubHoursExceptionInput,
  ) {
    return this.network.addHubHoursException(id, dto, u.userId);
  }

  @RequirePermission('logistics.manage')
  @Delete('hubs/:id/hours/exceptions/:exceptionId')
  removeHubHoursException(@CurrentUser() u: AuthContext, @Param('id') id: string, @Param('exceptionId') exceptionId: string) {
    return this.network.removeHubHoursException(id, exceptionId, u.userId);
  }

  /**
   * Is this hub open right now, or at a supplied instant, and if not, when
   * does it next open (BMPL-271). `at` is an optional explicit override for
   * "what about at this time" — the default is always this server's own
   * clock, never a client-supplied one.
   *
   * THIS IS NOT MERELY A DIAGNOSTIC: `LogisticsNetworkService.hubHoursStatus`
   * is the exact resolution `ShipmentDispatchService.dispatchLeg` calls
   * in-process to DEFER a FIRST_MILE leg whose destination hub is closed at
   * the projected arrival instant (shipment-dispatch.service.ts, BMPL-287)
   * — a dispatch gate, not a display. This HTTP route itself also backs the
   * admin hours editor's "right now" status line (#1052), and the batched
   * form of the same resolution (`hubHoursStatusBatch`) feeds the
   * customer-facing terminal picker and an active shipment's journey view.
   */
  @RequirePermission('logistics.read')
  @Get('hubs/:id/hours/status')
  hubHoursStatus(@Param('id') id: string, @Query('at') at?: string) {
    let instant: Date | undefined;
    if (at !== undefined) {
      instant = new Date(at);
      if (Number.isNaN(instant.getTime())) throw new BadRequestException('at must be a valid ISO date-time.');
    }
    return this.network.hubHoursStatus(id, instant);
  }

  /**
   * Courier lanes: two towns one courier can drive between.
   *
   * Under logistics.manage with hubs and routes, because it is the same job —
   * describing what the network can actually do — and the same person does it.
   * Deliberately NOT exposed publicly: a lane is not somewhere a customer goes,
   * it is a fact the planner uses, and listing lanes to customers would read as
   * a timetable we are not offering.
   */
  @RequirePermission('logistics.read')
  @Get('courier-lanes')
  listCourierLanes() {
    return this.network.listCourierLanes();
  }

  @RequirePermission('logistics.manage')
  @Post('courier-lanes')
  createCourierLane(
    @CurrentUser() u: AuthContext,
    @Body(ZodBody(createCourierLaneSchema)) dto: CreateCourierLaneInput,
  ) {
    return this.network.createCourierLane(dto, u.userId);
  }

  @RequirePermission('logistics.manage')
  @Patch('courier-lanes/:id')
  updateCourierLane(
    @CurrentUser() u: AuthContext,
    @Param('id') id: string,
    @Body(ZodBody(updateCourierLaneSchema)) dto: UpdateCourierLaneInput,
  ) {
    return this.network.updateCourierLane(id, dto, u.userId);
  }

  /* ---- shipments ---- */

  /** The operations board. Declared BEFORE `:reference` so it is not swallowed. */
  @RequirePermission('logistics.read')
  @Get('shipments')
  listShipments(@Query() query: Record<string, string>) {
    return this.shipments.listForOps(shipmentListSchema.parse(query) as ShipmentListInput);
  }

  /** What a terminal should be expecting, for the handoff desk. */
  @RequirePermission('logistics.read')
  @Get('hubs/:id/expected')
  expected(@Param('id') id: string) {
    return this.shipments.expectedAtHub(id);
  }

  @RequirePermission('logistics.read')
  @Get('shipments/:reference')
  track(@CurrentUser() u: AuthContext, @Param('reference') reference: string) {
    return this.shipments.track(reference, { userId: u.userId, isStaff: true });
  }

  /* ---- legs ---- */

  /**
   * Manual driver assignment. `dispatchAutomatic`'s current value does not
   * change when this is needed — assign/reassign exist for leg states
   * automatic dispatch cannot or has not resolved on its own. Who may be
   * chosen, and every refusal the automatic engine enforces (payment, parcel
   * location, the simulation boundary, the sender never couriering their own
   * parcel), is enforced again in the service.
   */
  @RequirePermission('logistics.operate')
  @Get('legs/:id/eligible-drivers')
  eligibleDrivers(@Param('id') id: string) {
    return this.legDispatch.eligibleDriversForLeg(id);
  }

  /**
   * WS-A-EDWARD-DISPATCH: a sibling read alongside the bare array above —
   * same permission, no new one — naming every plausible driver excluded
   * from it and why. See ShipmentDispatchService.excludedDriversForLeg's
   * own comment for the contract (agreed with Phyllis) and why this is a
   * separate route rather than a wider response on the existing one.
   */
  @RequirePermission('logistics.operate')
  @Get('legs/:id/excluded-drivers')
  excludedDrivers(@Param('id') id: string) {
    return this.legDispatch.excludedDriversForLeg(id);
  }

  @RequirePermission('logistics.operate')
  @Post('legs/:id/assign')
  assignLeg(@CurrentUser() u: AuthContext, @Param('id') id: string, @Body(ZodBody(assignShipmentLegSchema)) dto: AssignShipmentLegInput) {
    return this.legDispatch.adminAssign({ userId: u.userId }, id, dto);
  }

  @RequirePermission('logistics.operate')
  @Post('legs/:id/reassign')
  reassignLeg(@CurrentUser() u: AuthContext, @Param('id') id: string, @Body(ZodBody(reassignShipmentLegSchema)) dto: ReassignShipmentLegInput) {
    return this.legDispatch.adminReassign({ userId: u.userId }, id, dto);
  }

  @RequirePermission('logistics.operate')
  @Post('legs/:id/start')
  start(@CurrentUser() u: AuthContext, @Param('id') id: string, @Req() req: Request) {
    return this.shipments.startLeg(id, { userId: u.userId, label: this.label(req) });
  }

  @RequirePermission('logistics.operate')
  @Post('legs/:id/depart')
  depart(@CurrentUser() u: AuthContext, @Param('id') id: string, @Body(ZodBody(legDepartSchema)) dto: LegDepartInput) {
    return this.shipments.departLeg(id, dto, { userId: u.userId });
  }

  @RequirePermission('logistics.operate')
  @Post('legs/:id/arrive')
  arrive(@CurrentUser() u: AuthContext, @Param('id') id: string) {
    return this.shipments.arriveLeg(id, { userId: u.userId });
  }

  /** Recording (or correcting) a real carrier-committed schedule — same gate as depart/arrive. */
  @RequirePermission('logistics.operate')
  @Post('legs/:id/schedule')
  schedule(@CurrentUser() u: AuthContext, @Param('id') id: string, @Body(ZodBody(legScheduleSchema)) dto: LegScheduleInput) {
    return this.shipments.scheduleLeg(id, dto, { userId: u.userId });
  }

  /**
   * Deliberate, audited reveal of a leg's handoff code for the receiving desk.
   *
   * logistics.verify, NOT logistics.operate — the catalog pre-provisioned it
   * for exactly this ("reveal a leg handoff PIN"), and the split mirrors the
   * delivery console, where deliveries.verify guards the PIN reveal separately
   * from working the delivery. Keeping them apart preserves the two-party
   * property: a pure operator completes a handoff only with a code somebody
   * else chose to give them.
   */
  @RequirePermission('logistics.verify')
  @StrictThrottle()
  @Get('legs/:id/handoff-pin')
  handoffPin(@CurrentUser() u: AuthContext, @Param('id') id: string) {
    return this.shipments.revealHandoffPin(id, { userId: u.userId });
  }

  /**
   * Completing a leg means proving the handoff, not asserting it.
   *
   * TERM-5: `dto.presentedCourierUserId` is how staff submit a FIRST_MILE
   * handoff — the courier presents their own self-revealed code
   * (ShipmentDriverService.revealOwnCode), staff never learn it
   * independently. Omitted, this behaves exactly as before: a LINE_HAUL
   * handoff (no assigned courier to present anything) still completes on
   * the code alone, and an ops account with no presented identity still
   * cannot stand in for an assigned courier on any other leg kind.
   *
   * TERM-7: `dto.presentedByAssignedCourier` does the same job without the
   * caller ever needing to know a courier's user id — ShipmentService.
   * completeLeg derives it from the leg's own assignment. Either flag
   * triggers that derivation; omitting both keeps this route's original,
   * unmodified behavior (BMPL-174) for a plain code-only submission.
   */
  @RequirePermission('logistics.operate')
  @StrictThrottle()
  @Post('legs/:id/handoff')
  handoff(@CurrentUser() u: AuthContext, @Param('id') id: string, @Body(ZodBody(legHandoffSchema)) dto: LegHandoffInput) {
    return this.shipments.completeLeg(id, dto, { userId: u.userId });
  }

  /**
   * TERM-5: release a LAST_MILE leg to the courier presenting their own
   * terminal code at the hub counter — the staff-submit path confirmPickup
   * never had, closing the "a courier collects from a terminal and nothing
   * verifies it" gap.
   *
   * TERM-7: when `dto.presentedCourierUserId` is omitted,
   * ShipmentService.staffReleaseToCourier derives the presenting courier
   * from the leg's own assignment — this route is always a staff
   * submission, so there is no self-submit fallback to omit it for. When
   * it IS supplied, it is left as given and checked against the live
   * assignment exactly like `handoff` above.
   */
  @RequirePermission('logistics.operate')
  @StrictThrottle()
  @Post('legs/:id/release-to-courier')
  releaseToCourier(
    @CurrentUser() u: AuthContext,
    @Param('id') id: string,
    @Body(ZodBody(legReleaseToCourierSchema)) dto: LegReleaseToCourierInput,
  ) {
    return this.shipments.staffReleaseToCourier(id, dto, { userId: u.userId });
  }

  @RequirePermission('logistics.operate')
  @Post('legs/:id/exception')
  exception(@CurrentUser() u: AuthContext, @Param('id') id: string, @Body(ZodBody(legExceptionSchema)) dto: LegExceptionInput) {
    return this.shipments.flagException(id, dto, { userId: u.userId });
  }

  /**
   * The way back out of an exception. `logistics.operate`, same as the way in:
   * flagging and resolving are the same operator's job. RESUME continues the
   * leg where it stood; RELEASE_DRIVER re-queues an uncollected leg. A parcel
   * already in a driver's hands cannot be released here — that needs a policy
   * nobody has written, and the service refuses rather than inventing one.
   */
  @RequirePermission('logistics.operate')
  @Post('legs/:id/resolve-exception')
  resolveException(
    @CurrentUser() u: AuthContext,
    @Param('id') id: string,
    @Body(ZodBody(resolveLegExceptionSchema)) dto: ResolveLegExceptionInput,
  ) {
    return this.shipments.resolveException(id, dto, { userId: u.userId });
  }

  /**
   * MDF-1074: the one way out of a leg stranded because its OWN shipment was
   * already resolved another way (returned/rerouted) — `resolve-exception`
   * above refuses both of its resolutions for exactly this leg, by design
   * (the original attempt is over), so this is a deliberately separate,
   * narrower action. `logistics.operate`, same tier as flagging/resolving
   * the exception itself: it releases a driver assignment and records why,
   * it never charges anyone.
   */
  @RequirePermission('logistics.operate')
  @Post('legs/:id/recover-stranded')
  recoverStranded(
    @CurrentUser() u: AuthContext,
    @Param('id') id: string,
    @Body(ZodBody(recoverStrandedLegSchema)) dto: RecoverStrandedLegInput,
  ) {
    return this.shipments.recoverStrandedLeg(id, dto, { userId: u.userId });
  }

  /**
   * BMPL-183/343: what a return-to-sender would cost, for an exceptional
   * delivery leg — read-only, moves nothing. `logistics.operate`, the same
   * tier as flagging or resolving the exception itself: asking the price
   * creates no charge (owner Ruling 2 reserves `logistics.manage` for the
   * action that does).
   */
  @RequirePermission('logistics.operate')
  @Post('legs/:id/return-quote')
  previewReturn(@Param('id') id: string) {
    return this.shipments.previewReturn(id);
  }

  /**
   * PREPARES a return — writes a shipmentRoutingProposal row and charges
   * nothing itself (BMPL-375: staff action alone must never authorize a
   * customer wallet charge). Still takes `logistics.manage` rather than the
   * `logistics.operate` every other leg action on this controller uses,
   * because preparing a return is a stronger act than flagging or quoting
   * one (owner Ruling 2: a shipment action that creates a customer charge
   * takes the stricter permission). The customer's own explicit
   * confirmation is what actually enters the existing payment/escrow flow,
   * via the separate customer-authenticated `confirmRoutingProposal`.
   */
  @RequirePermission('logistics.manage')
  @Post('legs/:id/return-to-sender')
  returnToSender(
    @CurrentUser() u: AuthContext,
    @Param('id') id: string,
    @Body(ZodBody(returnToSenderSchema)) dto: ReturnToSenderInput,
  ) {
    return this.shipments.returnToSender(id, dto, { userId: u.userId });
  }

  /**
   * BMPL-343: what redirecting an exceptional leg to a NEW destination would
   * cost, read-only, moves nothing — same tier as `return-quote`, same
   * reasoning (owner Ruling 2).
   */
  @RequirePermission('logistics.operate')
  @Post('legs/:id/reroute-quote')
  previewReroute(@Param('id') id: string, @Body(ZodBody(previewRerouteSchema)) dto: PreviewRerouteInput) {
    return this.shipments.previewReroute(id, dto.destination);
  }

  /**
   * PREPARES a reroute — writes a shipmentRoutingProposal row and charges
   * nothing itself (BMPL-375: staff action alone must never authorize a
   * customer wallet charge). Still takes `logistics.manage`, the same
   * stronger-act-than-quoting reason `return-to-sender` needs it for
   * (owner Ruling 2). The customer's own explicit confirmation is what
   * actually enters the existing payment/escrow flow, via the separate
   * customer-authenticated `confirmRoutingProposal`.
   */
  @RequirePermission('logistics.manage')
  @Post('legs/:id/reroute')
  rerouteShipment(@CurrentUser() u: AuthContext, @Param('id') id: string, @Body(ZodBody(rerouteSchema)) dto: RerouteInput) {
    return this.shipments.rerouteShipment(id, dto, { userId: u.userId });
  }

  /** The recipient walked in and picked it up. No leg moves, so nothing else can
   *  close out a hub-ending journey. TERM-12: now a guessable-code route like
   *  every other handoff/pickup endpoint, so it gets the same StrictThrottle
   *  those already carry (`/legs/:id/handoff` above). */
  @RequirePermission('logistics.operate')
  @StrictThrottle()
  @Post('shipments/:id/collect')
  collect(@CurrentUser() u: AuthContext, @Param('id') id: string, @Body(ZodBody(collectShipmentSchema)) dto: CollectShipmentInput) {
    return this.shipments.recordCollection(id, dto.collectedByName, dto.code, { userId: u.userId });
  }

  /**
   * The way back out of a locked collection code (TERM-12 follow-up) —
   * `logistics.operate`, the same tier `/collect` and `/resolve-exception`
   * already use. Clears the attempt counter, not the code itself.
   */
  @RequirePermission('logistics.operate')
  @Post('shipments/:id/unlock-collection')
  unlockCollection(
    @CurrentUser() u: AuthContext,
    @Param('id') id: string,
    @Body(ZodBody(unlockShipmentCollectionSchema)) dto: UnlockShipmentCollectionInput,
  ) {
    return this.shipments.unlockCollection(id, dto.note, { userId: u.userId });
  }

  @RequirePermission('logistics.manage')
  @Post('shipments/:id/cancel')
  cancel(@CurrentUser() u: AuthContext, @Param('id') id: string, @Body(ZodBody(cancelShipmentSchema)) dto: CancelShipmentInput) {
    return this.shipments.cancel(id, dto, { userId: u.userId, isStaff: true });
  }

  private label(req: Request): string | undefined {
    const header = req.get('x-operator-label');
    return header ? header.slice(0, 120) : undefined;
  }
}

/**
 * Carrier profile self-service (BMPL-137) — the passenger-provider mirror.
 *
 * @Roles('CUSTOMER') exactly as passenger/provider's profile surface: the
 * profile is how an applying account STARTS being a carrier, so it cannot sit
 * behind the role the application has not granted yet. Everything operational
 * lives on the SHIPPING_PROVIDER-gated controller below instead.
 */
@Roles('CUSTOMER')
@Controller('shipping/provider')
export class ShippingProviderProfileController {
  constructor(private readonly providers: ShippingProviderService) {}

  @Get('profile')
  profile(@CurrentUser() u: AuthContext) {
    return this.providers.getProfile(u.userId);
  }

  @Put('profile')
  upsert(@CurrentUser() u: AuthContext, @Body(ZodBody(shippingProviderProfileSchema)) dto: ShippingProviderProfileInput) {
    return this.providers.upsertProfile(u.userId, dto);
  }

  @Patch('profile')
  update(@CurrentUser() u: AuthContext, @Body(ZodBody(shippingProviderProfileUpdateSchema)) dto: ShippingProviderProfileUpdateInput) {
    return this.providers.updateProfile(u.userId, dto);
  }

  /**
   * D5's one self-service status transition: REJECTED -> PENDING only,
   * refused at the service layer for every other status. No body — there
   * is nothing to submit beyond "review me again"; a carrier editing what
   * was wrong uses PATCH profile first.
   */
  @Post('profile/resubmit')
  resubmit(@CurrentUser() u: AuthContext) {
    return this.providers.resubmit(u.userId);
  }
}

/**
 * Carrier-operator self-service (BMPL-137).
 *
 * A transport leg is flown, sailed or driven by a carrier BML does not
 * employ. This is that carrier's own surface: two independent gates, both
 * deliberate — the APPROVED SHIPPING_PROVIDER role here, and an ACTIVE
 * membership in an ACTIVE organization resolved per request in the service.
 * A member sees exactly the legs linked to their organizations and confirms
 * what physically happened — departed, arrived. Every write funnels into the
 * SAME leg state machine the admin console uses; a cross-org id answers 404
 * exactly like a missing one.
 *
 * Handoff completion is deliberately NOT here: completing a leg means proving
 * the handoff with the code the RECEIVING side holds, and that stays with the
 * receiving desk (phase 2 is its own card). Generic across air, water taxi
 * and bus by construction — nothing in it knows a mode.
 */
@Roles('SHIPPING_PROVIDER')
@Controller('shipping/provider')
export class ShippingProviderLegsController {
  constructor(private readonly providers: ShippingProviderService) {}

  /** Every transport leg on my organizations, newest first. */
  @Get('legs')
  myLegs(@CurrentUser() u: AuthContext) {
    return this.providers.myLegs(u.userId);
  }

  @Get('legs/:id')
  leg(@CurrentUser() u: AuthContext, @Param('id') id: string) {
    return this.providers.myLeg(u.userId, id);
  }

  /**
   * MDF-611: the carrier's own code to present at the destination hub
   * counter — the LINE_HAUL analogue of DriverShippingController's
   * `/driver/shipping-jobs/:id/code`. Always `kind: 'handoff'` (a LINE_HAUL
   * leg has no pickup code of its own to present) — kept in the same shape
   * as that endpoint for contract parity, not a narrower one invented here.
   */
  @StrictThrottle()
  @Get('legs/:id/code')
  revealCode(@CurrentUser() u: AuthContext, @Param('id') id: string) {
    return this.providers.revealCode(u.userId, id);
  }

  @Post('legs/:id/depart')
  depart(@CurrentUser() u: AuthContext, @Param('id') id: string, @Body(ZodBody(legDepartSchema)) dto: LegDepartInput) {
    return this.providers.depart(u.userId, id, dto);
  }

  @Post('legs/:id/arrive')
  arrive(@CurrentUser() u: AuthContext, @Param('id') id: string) {
    return this.providers.arrive(u.userId, id);
  }

  @Post('legs/:id/schedule')
  schedule(@CurrentUser() u: AuthContext, @Param('id') id: string, @Body(ZodBody(legScheduleSchema)) dto: LegScheduleInput) {
    return this.providers.schedule(u.userId, id, dto);
  }

  /** D3 — mutual consent. setOperator (admin) only proposes; this is the
   *  carrier accepting that proposal before depart/arrive/schedule unlock. */
  @Post('legs/:id/accept')
  acceptLeg(@CurrentUser() u: AuthContext, @Param('id') id: string) {
    return this.providers.acceptLeg(u.userId, id);
  }

  /** The other half: returns the leg to unassigned and alerts operations —
   *  never silently advances the shipment (D3's named risk area). */
  @Post('legs/:id/reject')
  rejectLeg(@CurrentUser() u: AuthContext, @Param('id') id: string, @Body(ZodBody(legOperatorRejectSchema)) dto: LegOperatorRejectInput) {
    return this.providers.rejectLeg(u.userId, id, dto);
  }
}

/**
 * Carrier route-schedule self-service (BMPL-186).
 *
 * Whether a scheduled service actually runs on a given date — the
 * CONFIGURATION capability the owner authorized while the DATA stays gated
 * (no route is seeded with a real pattern anywhere in this change). Same two
 * gates as the legs surface above: the APPROVED SHIPPING_PROVIDER role, and
 * an ACTIVE membership in the organization that operates the route, resolved
 * fresh per request. A cross-org route id answers 404 exactly like a missing
 * one — assertMyRoute is the ONE place that boundary is enforced, and every
 * method here goes through it before touching a row.
 */
@Roles('SHIPPING_PROVIDER')
@Controller('shipping/provider')
export class ShippingProviderRoutesController {
  constructor(private readonly providers: ShippingProviderService) {}

  /** Every route my organizations operate — how a carrier finds the route id to configure. */
  @Get('routes')
  myRoutes(@CurrentUser() u: AuthContext) {
    return this.providers.myRoutes(u.userId);
  }

  /** MDF-526: every active, unclaimed route on my side of the simulation
   *  boundary — how a carrier finds a route id to claim, without ever being
   *  handed or typing one it can't see named by hub. */
  @Get('routes/available')
  availableRoutes(@CurrentUser() u: AuthContext) {
    return this.providers.availableRoutes(u.userId);
  }

  @Get('routes/:id/schedule')
  schedule(@CurrentUser() u: AuthContext, @Param('id') id: string) {
    return this.providers.myRouteSchedule(u.userId, id);
  }

  /** Replaces the whole weekly pattern - see setRouteWeeklyScheduleSchema for why. */
  @Put('routes/:id/schedule')
  setSchedule(@CurrentUser() u: AuthContext, @Param('id') id: string, @Body(ZodBody(setRouteWeeklyScheduleSchema)) dto: SetRouteWeeklyScheduleInput) {
    return this.providers.setMyRouteWeeklySchedule(u.userId, id, dto);
  }

  @Post('routes/:id/schedule/exceptions')
  addScheduleException(
    @CurrentUser() u: AuthContext,
    @Param('id') id: string,
    @Body(ZodBody(addRouteScheduleExceptionSchema)) dto: AddRouteScheduleExceptionInput,
  ) {
    return this.providers.addMyRouteScheduleException(u.userId, id, dto);
  }

  @Delete('routes/:id/schedule/exceptions/:exceptionId')
  removeScheduleException(@CurrentUser() u: AuthContext, @Param('id') id: string, @Param('exceptionId') exceptionId: string) {
    return this.providers.removeMyRouteScheduleException(u.userId, id, exceptionId);
  }

  /**
   * Self-service scope: claim an EXISTING, currently-unassigned route.
   * Never creates a route or sets its price/mode — those stay admin-entered
   * business configuration. `providerProfileId` is optional in the body;
   * omitted, it resolves to the caller's own org when they belong to
   * exactly one.
   *
   * Schedule is a separate matter — see `claimRoute`'s own doc comment
   * (`shipping-provider.service.ts`) and the MDF-528 migration comment
   * (`packages/database`): the weekly-schedule/exception routes just above
   * ARE carrier self-service, and DO reach a real customer quote through
   * the pre-existing planner path.
   */
  @Post('routes/:id/claim')
  claim(@CurrentUser() u: AuthContext, @Param('id') id: string, @Body(ZodBody(claimRouteOperatorSchema)) dto: ClaimRouteOperatorInput) {
    return this.providers.claimRoute(u.userId, id, dto);
  }

  @Post('routes/:id/release')
  release(@CurrentUser() u: AuthContext, @Param('id') id: string) {
    return this.providers.releaseRoute(u.userId, id);
  }
}

/**
 * Carrier own-membership self-service (MDF-COURIER): "lift the admin-only
 * constraint for a provider's OWN membership only — ownership check, not a
 * role bypass." Same two-gate shape as the legs/routes controllers above,
 * plus a THIRD check inside the service itself: only the org's OWNER
 * membership may add or end anyone else, exactly mirroring the asymmetry
 * addMember/endMember already enforce on the admin door this reuses.
 */
@Roles('SHIPPING_PROVIDER')
@Controller('shipping/provider')
export class ShippingProviderMembersController {
  constructor(private readonly providers: ShippingProviderService) {}

  @Get('members')
  myMembers(@CurrentUser() u: AuthContext) {
    return this.providers.myMembers(u.userId);
  }

  @Post('members')
  addMember(@CurrentUser() u: AuthContext, @Body(ZodBody(addProviderMemberSchema)) dto: AddProviderMemberInput) {
    return this.providers.addMyMember(u.userId, dto);
  }

  @Post('members/:userId/end')
  endMember(@CurrentUser() u: AuthContext, @Param('userId') userId: string) {
    return this.providers.endMyMember(u.userId, userId);
  }
}
