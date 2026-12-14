import { randomBytes } from 'node:crypto';
import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { hashPassword, verifyPassword } from '@bmpl/authentication';
import type {
  DeliveryStatus,
  JobApplicationStatus,
  PassengerBookingStatus,
  PassengerTripStatus,
  Prisma,
  ShipmentStatus,
  WalletHoldStatus,
} from '@bmpl/database';
import type { DeleteAccountInput, UpdateProfileInput } from '@bmpl/validation';
import {
  AVATAR_REJECTION_REASONS,
  avatarNeedsApproval,
  avatarRejectionMessage,
  isAllowedAvatarMime,
  MAX_AVATAR_BYTES,
  ROLE_DEFINITIONS,
  roleRequiresAvatar,
  sniffProductImageMime,
  STORAGE_PREFIX,
  TERMINAL_DELIVERY_STATUSES,
  type AvatarStatus,
  type RoleCode,
} from '@bmpl/shared';
import { PrismaService } from '../prisma/prisma.service';
import { StorageService, type Visibility } from '../storage/storage.service';
import { UploadIngestService } from '../storage/upload-ingest.service';
import { AvatarVisionService } from '../storage/avatar-vision.service';
import { AuditService } from '../audit/audit.service';
import { SessionService } from '../auth/session.service';
import { VendorService } from '../vendor/vendor.service';
import { publicAvatarUrl } from '../common/avatar-url';

/** The committed-and-not-yet-finished delivery/courier statuses — a driver
 *  in one of these cannot simply vanish; see {@link UsersService.liveResponsibilities}.
 *  MDF-1074: EXCEPTION is deliberately included, same principle
 *  {@link LIVE_SHIPMENT_STATUSES}'s own comment already states for the
 *  shipment-level set three lines below this one ("still unresolved, not
 *  done") — this driver-level set had simply never had it applied. Without
 *  it, a driver's account could be deleted while they still held a flagged,
 *  unresolved job: RAISE_EXCEPTION's own `from` list means an OrderDelivery
 *  can only ever REACH EXCEPTION already mid-carry (PICKUP_CONFIRMED/
 *  IN_TRANSIT/ARRIVING), so every delivery in EXCEPTION is, structurally, a
 *  driver still holding a real customer's parcel — exactly the account this
 *  guard exists to stop from vanishing. */
const LIVE_DRIVER_STATUSES: DeliveryStatus[] = ['DRIVER_ACCEPTED', 'PICKUP_CONFIRMED', 'IN_TRANSIT', 'ARRIVING', 'EXCEPTION'];
/**
 * A vendor order that is genuinely still open. PENDING/PREPARING always are
 * (the vendor hasn't finished packing it). READY_FOR_PICKUP is NOT always
 * open: VendorOrder.status never advances past it for a DELIVERY order — the
 * real completion signal lives on OrderDelivery.status, not here (same fact
 * `SettlementService.settleVendorOrder` and `releaseReservationsInTx`'s own
 * guards already key off). A PICKUP order has no OrderDelivery row at all, so
 * `NOT: { delivery: { status: { in: TERMINAL_DELIVERY_STATUSES } } }` reads
 * true for it (nothing to match) exactly as intended — still awaiting
 * collection. ACCT-DELETE-DELIVERY-BLOCKS: before this, a DELIVERY order that
 * had already been delivered kept its vendor-order at READY_FOR_PICKUP
 * forever, permanently blocking the customer (and the vendor, on the
 * storefront-side check below) from ever deleting their account.
 */
const vendorOrderStillOpenWhere: Prisma.VendorOrderWhereInput = {
  OR: [
    { status: { in: ['PENDING', 'PREPARING'] } },
    { status: 'READY_FOR_PICKUP', NOT: { delivery: { status: { in: [...TERMINAL_DELIVERY_STATUSES] } } } },
  ],
};
/** The same "accepted but not yet finished" shape as {@link LIVE_DRIVER_STATUSES},
 *  applied to the separate PASSENGER_DRIVER vertical (PassengerTrip, not
 *  OrderDelivery/ShipmentLeg): a trip the driver has taken on but not yet
 *  completed, cancelled or exceptioned. */
const LIVE_PASSENGER_TRIP_STATUSES: PassengerTripStatus[] = ['ASSIGNED', 'EN_ROUTE_TO_PICKUP', 'IN_PROGRESS'];
/** Every ShipmentStatus except the three terminal ones (DELIVERED, CANCELLED,
 *  RETURNED) and DRAFT (nothing has been committed to yet, nobody is
 *  depending on this account to read anything out). EXCEPTION and REROUTED
 *  are deliberately included — the shipment is still unresolved, not done. */
const LIVE_SHIPMENT_STATUSES: ShipmentStatus[] = [
  'AWAITING_PICKUP',
  'FIRST_MILE',
  'AT_ORIGIN_HUB',
  'IN_TRANSIT',
  'AT_DESTINATION_HUB',
  'OUT_FOR_DELIVERY',
  'AWAITING_COLLECTION',
  'EXCEPTION',
  'REROUTED',
];
/** PassengerBooking states a provider still owes an answer or a seat to. */
const OPEN_PASSENGER_BOOKING_STATUSES: PassengerBookingStatus[] = ['REQUESTED', 'CONFIRMED'];
/** ACCT-DEL-PASSENGER-PROVIDER-NO-FLEET-REFUSAL: PassengerTrip states a
 *  provider still owes a departure on — every status before the trip
 *  reaches its own terminal COMPLETED/CANCELLED/EXCEPTION state. Broader
 *  than {@link LIVE_PASSENGER_TRIP_STATUSES} (that one is the DRIVER's own
 *  "taken on but not finished" shape, starting at ASSIGNED) because a trip
 *  this PROVIDER is on the hook for is a real commitment before it even has
 *  a driver — SCHEDULED and PENDING_ASSIGNMENT included — and the existing
 *  open-booking check below only catches it once a rider has actually
 *  booked a seat, which a scheduled departure with zero bookings yet never
 *  will. */
const OPEN_PASSENGER_PROVIDER_TRIP_STATUSES: PassengerTripStatus[] = [
  'SCHEDULED',
  'PENDING_ASSIGNMENT',
  'ASSIGNED',
  'EN_ROUTE_TO_PICKUP',
  'IN_PROGRESS',
];
/** JobApplication states an employer still owes a decision to. */
const OPEN_JOB_APPLICATION_STATUSES: JobApplicationStatus[] = [
  'SUBMITTED',
  'UNDER_REVIEW',
  'SHORTLISTED',
  'INTERVIEW_REQUESTED',
  'INTERVIEW_SCHEDULED',
  'OFFER_EXTENDED',
];
/** Wallet holds not yet resolved — HELD and AUTHORIZED are both still live;
 *  RELEASED is terminal. */
const OPEN_WALLET_HOLD_STATUSES: WalletHoldStatus[] = ['HELD', 'AUTHORIZED'];

/** Serializable view of the signed-in user + their roles. */
export interface MeView {
  id: string;
  email: string;
  firstName: string;
  lastName: string;
  phone: string | null;
  district: string | null;
  addressLine1: string | null;
  addressLine2: string | null;
  city: string | null;
  /** Stable public URL of the APPROVED picture, or null while there isn't one. */
  avatarUrl: string | null;
  avatarStatus: AvatarStatus;
  /** Short-lived signed URL so the owner can see the picture awaiting review. */
  avatarPendingUrl: string | null;
  /** Plain-language explanation when avatarStatus is REJECTED. */
  avatarRejectedReason: string | null;
  /** True when one of this user's approved roles makes a picture mandatory. */
  avatarRequired: boolean;
  status: string;
  emailVerified: boolean;
  activeRole: RoleCode | null;
  roles: Array<{
    roleCode: RoleCode;
    label: string;
    status: string;
    isSelectable: boolean;
  }>;
  /**
   * The admin permissions this user actually holds — the same grant rows the
   * PermissionsGuard evaluates (AuthContextService.build), so what a console
   * renders and what the API enforces can never disagree. Empty for everyone
   * who is not staff. Read-only knowledge of one's OWN permissions is not a
   * privilege: the first 403 reveals it anyway, just after the wrong button
   * was drawn.
   */
  adminPermissions: string[];
}

/** The outcome of an avatar upload, as the uploader sees it. */
export interface AvatarUploadResult {
  status: AvatarStatus;
  /** What to tell the user — approved, queued for review, or why it failed. */
  message: string;
  avatarUrl: string | null;
}

const APPROVED_MESSAGE = 'Your profile picture is live.';
const PENDING_MESSAGE =
  'Thanks — your photo is being reviewed. It usually takes less than a day, and we’ll let you know as soon as it’s live.';

@Injectable()
export class UsersService {
  private readonly logger = new Logger(UsersService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly ingest: UploadIngestService,
    private readonly vision: AvatarVisionService,
    private readonly audit: AuditService,
    private readonly sessions: SessionService,
    private readonly vendor: VendorService,
  ) {}

  /**
   * Stable, cacheable reference to a user's approved picture. API-relative for
   * the reasons documented on {@link publicAvatarUrl}; the route itself is public
   * and only ever serves an APPROVED picture — see UserAvatarController.
   */
  private avatarUrlFor(userId: string): string {
    return `/users/${userId}/avatar`;
  }

  async getMe(userId: string): Promise<MeView> {
    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
      include: { roles: true, adminPermissions: { select: { permission: true } } },
    });

    // The owner is the one person who may see a picture that isn't approved yet,
    // so they can tell what is actually being reviewed.
    const avatarPendingUrl = user.avatarPendingKey
      ? await this.signedOrNull(user.avatarPendingKey)
      : null;

    return {
      id: user.id,
      email: user.email,
      firstName: user.firstName,
      lastName: user.lastName,
      phone: user.phone,
      district: user.district,
      addressLine1: user.addressLine1,
      addressLine2: user.addressLine2,
      city: user.city,
      // The OWNER always sees their own picture, moderated or not — a customer's
      // avatar is cosmetic and shown inside their own account, which is exactly
      // here. Signed directly rather than via the public route, because that
      // route deliberately 404s for unmoderated pictures.
      avatarUrl: user.avatarKey
        ? await this.signedOrNull(user.avatarKey)
        : publicAvatarUrl(user),
      avatarStatus: user.avatarStatus,
      avatarPendingUrl,
      avatarRejectedReason:
        user.avatarStatus === 'REJECTED' ? avatarRejectionMessage(user.avatarRejectedReason) : null,
      avatarRequired: user.roles.some(
        (r) => r.status === 'APPROVED' && roleRequiresAvatar(r.roleCode),
      ),
      status: user.status,
      emailVerified: !!user.emailVerifiedAt,
      activeRole: user.activeRoleCode,
      roles: user.roles.map((r) => ({
        roleCode: r.roleCode as RoleCode,
        label: ROLE_DEFINITIONS[r.roleCode as RoleCode].label,
        status: r.status,
        isSelectable: r.status === 'APPROVED',
      })),
      adminPermissions: user.adminPermissions.map((p) => p.permission).sort(),
    };
  }

  async updateProfile(userId: string, input: UpdateProfileInput): Promise<MeView> {
    await this.prisma.user.update({
      where: { id: userId },
      data: {
        firstName: input.firstName,
        lastName: input.lastName,
        phone: input.phone || null,
        district: input.district,
        addressLine1: input.addressLine1 || null,
        addressLine2: input.addressLine2 || null,
        city: input.city || null,
      },
    });
    return this.getMe(userId);
  }

  /**
   * Upload a profile picture (browser → API → private storage).
   *
   * The face check runs on the raw bytes BEFORE anything is written to storage,
   * so a picture that fails is never persisted at all. A picture that passes goes
   * live immediately; anything the checker is unsure about — including when no
   * vision provider is configured — is stored as pending and queued for an admin.
   *
   * A previously approved picture is left in place throughout: a rejected or
   * still-pending replacement never takes down the photo the user already had.
   */
  async uploadAvatar(
    userId: string,
    buffer: Buffer | undefined,
    fileName?: string,
  ): Promise<AvatarUploadResult> {
    if (!buffer || buffer.length === 0) {
      throw new BadRequestException(
        'No image data was received. Please choose a file and try again.',
      );
    }
    if (buffer.length > MAX_AVATAR_BYTES) {
      throw new BadRequestException('That image is too large. Please use a photo under 5 MB.');
    }
    // Trust the bytes, never the declared Content-Type.
    const mime = sniffProductImageMime(buffer);
    if (!mime || !isAllowedAvatarMime(mime)) {
      throw new BadRequestException('Unsupported image type. Use JPEG, PNG, or WebP.');
    }

    // Whether this picture is an identity claim or decoration depends entirely on
    // who is uploading it. A customer's avatar asserts nothing, so it publishes
    // instantly; a driver's is what someone checks at their door, so it is
    // reviewed. Gating both on the same queue made every new customer wait for a
    // decision that protects nobody.
    if (!(await this.avatarNeedsApproval(userId))) {
      return this.publishUnmoderated(userId, buffer, fileName);
    }

    const verdict = await this.vision.check(buffer);
    if (verdict.decision === 'REJECT') {
      // Record the attempt so repeat offenders are visible, but store nothing.
      await this.prisma.user.update({
        where: { id: userId },
        data: {
          avatarStatus: 'REJECTED',
          avatarPendingKey: null,
          avatarRejectedReason: verdict.reason,
          avatarFaceScore: verdict.faceScore,
          avatarSubmittedAt: new Date(),
          avatarReviewedAt: new Date(),
          avatarReviewedById: null,
        },
      });
      await this.audit.record({
        action: 'AVATAR_AUTO_REJECTED',
        actorId: userId,
        targetUserId: userId,
        newValue: { reason: verdict.reason, faceScore: verdict.faceScore },
      });
      throw new BadRequestException(avatarRejectionMessage(verdict.reason));
    }

    const { key } = await this.ingest.image(buffer, STORAGE_PREFIX.avatar(userId), 'private', {
      fileName,
      fallbackName: 'avatar',
      maxBytes: MAX_AVATAR_BYTES,
    });

    if (verdict.decision === 'APPROVE') {
      const previousKey = await this.replaceApprovedAvatar(userId, key, verdict.faceScore);
      await this.deleteQuietly(previousKey, 'private');
      await this.audit.record({
        action: 'AVATAR_AUTO_APPROVED',
        actorId: userId,
        targetUserId: userId,
        newValue: { faceScore: verdict.faceScore },
      });
      return { status: 'APPROVED', message: APPROVED_MESSAGE, avatarUrl: this.avatarUrlFor(userId) };
    }

    // REVIEW — hold it for a human and keep any existing approved picture live.
    const previous = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: { avatarPendingKey: true, avatarKey: true, avatarStatus: true },
    });
    await this.prisma.user.update({
      where: { id: userId },
      data: {
        avatarPendingKey: key,
        avatarStatus: 'PENDING',
        avatarRejectedReason: null,
        avatarFaceScore: verdict.faceScore,
        avatarSubmittedAt: new Date(),
        avatarReviewedAt: null,
        avatarReviewedById: null,
      },
    });
    // A superseded pending upload is dead weight in the bucket.
    await this.deleteQuietly(previous.avatarPendingKey, 'private');
    await this.audit.record({
      action: 'AVATAR_SUBMITTED',
      actorId: userId,
      targetUserId: userId,
      newValue: { faceScore: verdict.faceScore, note: verdict.note },
    });
    return {
      status: 'PENDING',
      message: PENDING_MESSAGE,
      avatarUrl: previous.avatarKey ? this.avatarUrlFor(userId) : null,
    };
  }

  /**
   * True when this user holds a role whose picture is a verified identity claim.
   * Read from APPROVED roles only — a pending driver application does not yet put
   * anyone at someone's door, so it does not yet gate their avatar.
   */
  private async avatarNeedsApproval(userId: string): Promise<boolean> {
    const roles = await this.prisma.userRole.findMany({
      where: { userId, status: 'APPROVED' },
      select: { roleCode: true },
    });
    return avatarNeedsApproval(roles.map((r) => r.roleCode));
  }

  /**
   * Store and publish a picture immediately — the customer path. No face check,
   * no pending state, no queue.
   *
   * Content safety still has a backstop: an admin can take any avatar down (see
   * {@link rejectAvatar}), which is takedown-on-report rather than review-before-
   * publish. That keeps the abuse lever without making 99% of users wait.
   */
  private async publishUnmoderated(
    userId: string,
    buffer: Buffer,
    fileName?: string,
  ): Promise<AvatarUploadResult> {
    const { key } = await this.ingest.image(buffer, STORAGE_PREFIX.avatar(userId), 'private', {
      fileName,
      fallbackName: 'avatar',
      maxBytes: MAX_AVATAR_BYTES,
    });
    // moderated=false: cosmetic, so it never reaches the public avatar route.
    const previousKey = await this.replaceApprovedAvatar(userId, key, null, undefined, false);
    await this.deleteQuietly(previousKey, 'private');
    await this.audit.record({
      action: 'AVATAR_AUTO_APPROVED',
      actorId: userId,
      targetUserId: userId,
      newValue: { moderated: false },
    });
    return { status: 'APPROVED', message: APPROVED_MESSAGE, avatarUrl: this.avatarUrlFor(userId) };
  }

  /** Remove the user's picture entirely, falling back to their initials. */
  async removeAvatar(userId: string): Promise<MeView> {
    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: { avatarKey: true, avatarPendingKey: true },
    });
    await this.prisma.user.update({
      where: { id: userId },
      data: {
        avatarKey: null,
        avatarPendingKey: null,
        avatarStatus: 'NONE',
        avatarRejectedReason: null,
        avatarFaceScore: null,
        avatarSubmittedAt: null,
        avatarReviewedAt: null,
        avatarReviewedById: null,
      },
    });
    await this.deleteQuietly(user.avatarKey, 'private');
    await this.deleteQuietly(user.avatarPendingKey, 'private');
    await this.audit.record({ action: 'AVATAR_REMOVED', actorId: userId, targetUserId: userId });
    return this.getMe(userId);
  }

  /**
   * MDF-924: self-service account deletion. Reauthentication (the CURRENT
   * password) is required, same as changePassword — a live session alone
   * is not enough proof for a one-way destructive action.
   *
   * No row this touches is ever DELETED except `SavedAddress` (nothing else
   * has a foreign key into one — see {@link anonymizePersonalData}). Every
   * other table — the `users` row itself, plus the role-profile and
   * identity tables {@link anonymizePersonalData} covers — is ANONYMIZED in
   * place instead, because real foreign keys from orders, shipments, the
   * audit log, delivery/shipment history and wallet accounts must keep
   * pointing at a real row. (Acceptance round 1 caught that this method
   * originally anonymized ONLY the `users` row and left a driver's licence
   * number, a saved home address, and several other role profiles' contact
   * details sitting under a user named "Deleted User" — fixed here by
   * extending the same anonymize-not-delete treatment to every personal-data
   * table this account actually populated.)
   *
   * A live storefront is also SUSPENDED here (see the `vendor.moderate` call
   * below) — reusing the existing admin mechanism, not a parallel one.
   *
   * WHAT THIS ACTUALLY PROMISES (owner ruling, acceptance round 2/3): this
   * is PROFILE ANONYMIZED, PAST TRANSACTION RECORDS RETAINED — not "account
   * deleted" in the sense a caller might assume. `OrderAddress.fullName`/
   * `phone`/`addressLine1` and `OrderDelivery.recipientName` on a COMPLETED
   * order or shipment are deliberately left untouched (they are the
   * vendor's/carrier's own record of work performed, not solely this
   * account's data — root CLAUDE.md's no-fabrication-of-business-records
   * line, applied to retention). The practical consequence: a vendor,
   * admin or driver reading a PAST order can still see this person's real
   * name, phone and delivery address on it, indefinitely, even though the
   * `users` row now reads "Deleted User" — because that screen's customer
   * name and the order's own stored address come from two different
   * sources. Any user-facing copy describing this action must not claim
   * more than this — see the PR body for the acceptance ruling this
   * paraphrases.
   *
   * Refuses first — before changing anything — when the account currently
   * holds a live responsibility only a hand-off can clear, or funds nothing
   * can be done with once nobody can sign in to spend them; see
   * {@link liveResponsibilities}.
   *
   * Every session is revoked afterward, including the one that made this
   * call.
   */
  async deleteAccount(
    userId: string,
    input: DeleteAccountInput,
    meta: { ipAddress?: string },
  ): Promise<void> {
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: userId } });
    const ok = await verifyPassword(user.passwordHash, input.currentPassword);
    if (!ok) {
      throw new BadRequestException('Current password is incorrect.');
    }

    const reasons = await this.liveResponsibilities(userId);
    if (reasons.length > 0) {
      throw new ConflictException({
        message: 'Your account cannot be deleted yet.',
        reasons,
      });
    }

    // Suspend a live storefront BEFORE anonymizing anything, reusing
    // VendorService.moderate() exactly as the admin console does — see
    // UsersModule's VendorModule import. Only called when the storefront is
    // actually APPROVED (live/orderable): liveResponsibilities already
    // refused above if it had an open order, so an APPROVED storefront here
    // has nothing outstanding to lose; any other status (DRAFT/PENDING/
    // REJECTED/already SUSPENDED) has nothing for moderate() to transition
    // away from, and moderate() throws if called on one of those, so this
    // guard is load-bearing, not defensive filler.
    //
    // Acceptance round 3, transaction boundary: `moderate()` opens and
    // commits its OWN `$transaction` internally (vendor.service.ts) — it
    // takes no external `tx`, and giving it one would mean either widening
    // this card's file boundary into vendor.service.ts or duplicating its
    // transition/audit/notification logic here, the exact "second way to do
    // something that already works" root CLAUDE.md §12 calls a defect. So
    // this call is deliberately OUTSIDE the anonymize transaction below, not
    // an oversight — and that ordering is the safer of the two failure
    // directions, not just the simpler one: if the anonymize transaction
    // then fails, the result is a SUSPENDED storefront on an otherwise
    // intact, still-logged-in account — recoverable in one step (an admin
    // restore()s it, or the owner retries delete) and nobody is left
    // accountable for nothing. Reversing the order would risk the opposite
    // failure — an anonymized "Deleted User" account whose storefront is
    // still APPROVED and orderable, with nobody left to run it — which is
    // the worse of the two states to be caught in.
    //
    // The one real consequence of this ordering (acceptance round 4): in
    // that failure case, moderate() has ALREADY sent the owner a
    // notification saying their storefront was suspended because they
    // deleted their account — while the account is, in fact, still ACTIVE
    // and they are still logged in. Low probability, and the ordering
    // above is still the right call; a reader of this comment should not
    // have to rediscover that the notification has already left the
    // building.
    const vendor = await this.prisma.vendorProfile.findUnique({
      where: { userId },
      select: { id: true, approvalStatus: true },
    });
    if (vendor?.approvalStatus === 'APPROVED') {
      await this.vendor.moderate(
        { userId, ipAddress: meta.ipAddress },
        vendor.id,
        'suspend',
        'Storefront suspended automatically: its owner deleted their account.',
      );
    }

    // Unique, deterministic, and never reachable as a real registration —
    // register() lower-cases nothing special here, but no real address can
    // ever collide with this host, and the user's own id makes it unique
    // without a retry loop.
    const anonymizedEmail = `deleted-${userId}@deleted.bmpl.internal`;
    // A random hash nobody knows and nothing derives from the request —
    // this account must never be able to log in again, even if some other
    // guard were ever removed.
    const unusablePasswordHash = await hashPassword(randomBytes(32).toString('hex'));

    const previous = await this.prisma.$transaction(async (tx) => {
      const before = await tx.user.findUniqueOrThrow({
        where: { id: userId },
        select: { avatarKey: true, avatarPendingKey: true },
      });
      await tx.user.update({
        where: { id: userId },
        data: {
          email: anonymizedEmail,
          passwordHash: unusablePasswordHash,
          firstName: 'Deleted',
          lastName: 'User',
          phone: null,
          district: null,
          addressLine1: null,
          addressLine2: null,
          city: null,
          avatarKey: null,
          avatarPendingKey: null,
          avatarStatus: 'NONE',
          avatarRejectedReason: null,
          status: 'DEACTIVATED',
          deletedAt: new Date(),
        },
      });
      const orphanedKeys = await this.anonymizePersonalData(tx, userId);
      await this.audit.record(
        { action: 'USER_ACCOUNT_DELETED', actorId: userId, targetUserId: userId, ipAddress: meta.ipAddress },
        tx,
      );
      // ACCT-DELETE-PII-REMNANTS: a revoked session, and a historical audit
      // row this account appears in as actor or target, have no remaining
      // reason to keep saying where the person connected from. Run LAST, not
      // inside anonymizePersonalData, specifically so it also catches the
      // ipAddress just written onto the USER_ACCOUNT_DELETED row above —
      // otherwise that row would be the one exception left standing.
      // `revokeAllForUser` below still flips every session's revokedAt; this
      // only strips the two network identifiers, on every one of this
      // user's sessions regardless of revoked state at this instant. The
      // audit ROW is never deleted or rewritten wholesale (apps/api/
      // CLAUDE.md section 7) — only the one ipAddress field inside it.
      await tx.session.updateMany({ where: { userId }, data: { ipAddress: null, userAgent: null } });
      await tx.auditLog.updateMany({ where: { actorId: userId }, data: { ipAddress: null } });
      await tx.auditLog.updateMany({ where: { targetUserId: userId }, data: { ipAddress: null } });
      return { avatarKey: before.avatarKey, avatarPendingKey: before.avatarPendingKey, orphanedKeys };
    });
    // Storage deletes are best-effort and not transactional — same pattern
    // as removeAvatar above.
    await this.deleteQuietly(previous.avatarKey, 'private');
    await this.deleteQuietly(previous.avatarPendingKey, 'private');
    for (const orphan of previous.orphanedKeys) {
      await this.deleteQuietly(orphan.key, orphan.visibility);
    }

    // A stolen session must not survive the account it belonged to being
    // deleted — including the session that made this very call.
    await this.sessions.revokeAllForUser(userId);
  }

  /**
   * MDF-924 acceptance round 2: anonymize every OTHER personal-data table
   * this account may have populated, not just the `users` row. Decided
   * table by table — not a uniform sweep — and every decision is written
   * down here so the next person doesn't have to re-derive it:
   *
   * - `SavedAddress` — DELETED outright. It is the one table in this list
   *   nothing else has a foreign key into (only `User.savedAddresses`
   *   points at it), so there is no dependent record an anonymize-in-place
   *   would be protecting.
   * - `DriverProfile` / `PassengerDriverProfile` — legalName, displayName,
   *   phone, home address, home coordinates, emergency contact, licence
   *   number and the profile photo are overwritten or cleared. A licence
   *   number is exactly the "personal data, not a transactional record"
   *   acceptance named. `licenceExpiry` and `homeDistrict` are left: the
   *   column is NOT NULL (a date can't be blanked without inventing a fake
   *   one) and a district alone isn't identifying. Both are also flipped
   *   `isActive: false` / `availability: OFFLINE` — a behavioural
   *   consequence of deletion (dispatch must stop treating a profile nobody
   *   can answer for as available), not a PII decision, but leaving it
   *   undone would mean this driver keeps getting offered jobs they can
   *   neither accept nor decline.
   * - `DriverVehicle` — licencePlate, registration and insurance
   *   identifiers are overwritten/cleared. make/model/year/colour are left
   *   — they describe the vehicle, not the person. Rows are KEPT, never
   *   deleted: delivery and shipment history still points at them.
   * - `JobSeekerProfile` — preferredName, legalName, contactEmail,
   *   contactPhone and the photo — exactly the fields named. `headline`/
   *   `summary` are free text the person wrote themselves and may contain
   *   anything, including other names; left alone deliberately, for the
   *   same reason the stored free-text columns elsewhere are a judgement
   *   call rather than a sweep (see the PR description).
   * - `EmployerProfile` / `AgencyProfile` — contactEmail/contactPhone only.
   *   companyName/name/legalName/slug are the BUSINESS's public identity,
   *   the same status as `VendorProfile.businessName` — not the deleting
   *   person's data to begin with.
   * - `PropertyOwnerProfile` / `RealEstateAgentProfile` — legalName,
   *   displayName, phone, email, photo. `RealEstateAgentProfile.isActive`
   *   is also set false, the same existing-lever reasoning as the driver
   *   case above; `bio` is left for the same free-text reason as
   *   `JobSeekerProfile`'s headline/summary.
   * - `VendorLocation` — addressLine1/2, coordinates and
   *   pickupInstructions are overwritten/cleared. `label`/city/district/
   *   country are left: label isn't personal, and city/district/country
   *   are required columns other operational reads (delivery zones,
   *   inventory-by-location) still rely on.
   *
   * Acceptance round 3 — four table families this method missed the first
   * time (spot-checked: `VendorProfile` itself was never updated at all):
   *
   * - `RoleApplicationDocument` — the actual uploaded identity/licence
   *   photos, found across EVERY `RoleApplication` this account ever
   *   submitted (any role, any outcome — not just the live profile it ended
   *   up with). `storageKey` is `@unique` and `NOT NULL`, so each row gets
   *   its own deterministic placeholder (one query per row, like
   *   `DriverVehicle` above) rather than one shared value; `label` is
   *   nullable and cleared. `contentType` (a MIME type like
   *   `application/pdf`) is left: it carries no personal data, and nulling
   *   a `NOT NULL` column buys no privacy.
   * - `JobSeekerResume` — the CV itself, a separate table from
   *   `JobSeekerProfile` (whose own photo this method already clears).
   *   Same per-row placeholder reasoning as the documents above; `label` is
   *   `NOT NULL` here, so it gets a literal replacement string instead of
   *   `null`.
   * - `VendorProfile.contactEmail`/`contactPhone` — the vendor row itself
   *   was never touched before this round; only its child `VendorLocation`
   *   rows were. For a sole trader these are the person's own contact
   *   details, not the business's public identity — unlike `businessName`,
   *   which stays for the same reason `EmployerProfile.companyName` does.
   * - `PassengerProviderProfile` / `ShippingProviderProfile` —
   *   `contactEmail`, `contactPhone`, `addressLine1`,
   *   `operatingLicenceNumber`. `businessName`/`district`/`city` are left:
   *   business identity and coarse location, not the person.
   *
   * Acceptance round 4 — a fifth table family, missed by all three prior
   * rounds (spot-checked: `PropertyDocument` was mentioned nowhere in this
   * file):
   *
   * - `PropertyDocument` — identity/ownership paperwork (`TITLE_DEED`,
   *   `PROOF_OF_OWNERSHIP`, `OWNER_AUTHORIZATION`, `AGENT_MANDATE`, etc.) in
   *   the PRIVATE bucket, hanging off `PropertyListing`, not off the user
   *   directly — reached only through `PropertyOwnerProfile.listings`
   *   (`PropertyListing.ownerProfileId`), the same per-row-placeholder
   *   treatment as `RoleApplicationDocument` above, because these are this
   *   OWNER's own identity/ownership documents and this is the owner
   *   leaving.
   *
   *   Deliberately NOT reached through `RealEstateAgentProfile.listings`
   *   (`PropertyListing.agentProfileId`): a listing an agent merely
   *   represents is still owned by someone else who has not deleted their
   *   account, and that owner's title deed is the OWNER's document, not
   *   the departing agent's — scrubbing it on the agent's own deletion
   *   would destroy a still-active owner's legal paperwork, which is a
   *   bug, not privacy. `AGENT_MANDATE`/`OWNER_AUTHORIZATION` on such a
   *   listing get the same bilateral-record treatment as `Message`/
   *   `MessageAttachment` below: an agreement between two parties, one of
   *   whom is still active, is not solely this departing account's record
   *   to rewrite.
   *
   * Deliberately left alone, stated rather than silently skipped:
   *
   * - `RealEstateAgentProfile.bio` — free text the person wrote themselves,
   *   which may itself contain a name or other personal detail no sweep can
   *   reliably find and which a blanket overwrite would just as easily
   *   destroy a harmless sentence. (`JobSeekerProfile.headline`/`summary`
   *   used to be grouped here under the identical reasoning — Stanley's
   *   full-database walk (ACCT-DELETE-PII-REMNANTS) found it was an
   *   oversight, not a considered policy, because `preferredName`/
   *   `contactPhone` on that SAME row were already cleared a few lines
   *   above. Reviews text — `Review`/`ReviewMedia`/`ReviewResponse`,
   *   `ReviewReport.note` — is explicitly NOT part of that ruling and stays
   *   out of scope here; that one goes to the owner.)
   * - `MessageAttachment` — files this account sent INTO a conversation
   *   with another party. (`Message.body` used to be grouped here too —
   *   ACCT-DELETE-PII-REMNANTS scrubs it now, scoped to `senderId: userId`
   *   only: this account's OWN words, never the counterparty's half of the
   *   same thread. A dated record of what the OTHER party said is still
   *   left exactly as it was — the thread still belongs to both sides,
   *   just no longer carries this account's own verbatim text once gone.)
   *
   * ACCT-DELETE-STORAGE-OBJECTS — a sixth gap, found while fixing the
   * `StorageService` default-visibility bug this card was actually about:
   * `VendorProfile.logoKey`/`bannerKey`, `EmployerProfile.logoKey`/
   * `bannerKey`, `AgencyProfile.logoKey`/`bannerKey` and
   * `PassengerProviderProfile.logoKey` were never referenced by this method
   * at all — not nulled, not queued for deletion. Each is a PUBLIC-bucket
   * key (schema.prisma), fixed below the same way `RealEstateAgentProfile.
   * photoKey` already was: null the column, queue the key with
   * `visibility: 'public'`. Unlike `businessName`/`companyName`/`name`
   * (the business's own public identity, left alone above), a logo or
   * banner image is a file someone uploaded — the same standing as the
   * avatar/photo keys this method already treats as personal data.
   *
   * MDF-949 — full re-trace against `schema.prisma` (not this method) as the
   * source of truth, prompted by two families the delivery report recorded
   * as "checked? no": NOTIFICATIONS, and whatever else outside the
   * user/profile graph had never been looked at.
   *
   * - `Notification` / `NotificationRecipient` / `NotificationPreference` —
   *   traced, nothing to fix. `Notification.title`/`body` is system-authored
   *   event text describing the SUBJECT of the event (an order, a vehicle, a
   *   job) — surveyed roughly 15 call sites across the API and found none
   *   that interpolate the recipient's own name/email/phone/address into the
   *   text; a notification is addressed "Your ..."/"You ...", never by name.
   *   `NotificationRecipient` and `NotificationPreference` carry no personal
   *   field of their own at all beyond the `userId` FK, which already reads
   *   through to the anonymized `User` row. Nothing here is a personal
   *   identifier this method needs to touch.
   * - `PassengerVehicle` — the real gap. Its own schema comment says it
   *   "mirrors DriverVehicle's approval/registration/insurance shape", and
   *   `DriverVehicle` already gets exactly that treatment above — but
   *   nothing anonymized `PassengerVehicle` at all. Fixed below, reached via
   *   `ownerDriverProfileId` only: that is the ONE vehicle this passenger
   *   driver personally owns, the passenger-transport equivalent of the
   *   single `DriverVehicle` a delivery driver owns. Deliberately NOT
   *   reached via `providerProfileId`: that is a FLEET vehicle a provider
   *   makes available to potentially several drivers via
   *   `PassengerFleetAffiliation`, any of whom may be actively assigned to
   *   it right now — the same still-active-other-party reasoning round 4
   *   gave for not touching an agent-represented `PropertyDocument`.
   *   `liveResponsibilities` now also refuses a `PassengerProviderProfile`
   *   with an affiliated active fleet driver or a scheduled/in-progress
   *   trip, even with zero open bookings (ACCT-DEL-PASSENGER-PROVIDER-NO-FLEET-REFUSAL)
   *   — this comment previously said there was no check at all for that
   *   shape, which went stale the moment the open-booking check below was
   *   added for the narrower case; see `liveResponsibilities` itself.
   *
   * Surveyed and left alone, for the reasons already given above for a
   * similarly-shaped field, not re-explained per table: `RoleApplication.
   * message`, `JobApplication.coverLetter`/`employerNotes`,
   * `JobApplicationAnswer`, `JobInterview.notes`/`location`,
   * `PassengerFleetAffiliation.message`,
   * `ReviewReport.note` (free text / bilateral record, the
   * headline-or-Message reasoning above). `PropertyEnquiry.message`/
   * `contactPhone` and `PropertyViewingRequest.message` (a message sent TO a
   * listing owner who has not deleted their account — the Message
   * reasoning, not the SavedAddress one). `TerminalCompanyProfile.
   * contactEmail`/`contactPhone` and `TerminalCompanyInvite.email` (the
   * company's own multi-member business record, never 1:1 with a single
   * deleting user the way `VendorProfile` is). `Review`/`ReviewMedia`/
   * `ReviewResponse` (the author's name/face is a live join to the already-
   * anonymized `User` row, never a separately stored copy; `title`/`body`
   * are the same free-text judgment call as `RealEstateAgentProfile.bio`,
   * and explicitly out of this card per the owner — see above).
   * `PassengerBooking`'s pickup/dropoff snapshot (the `OrderAddress`/
   * `OrderDelivery` owner-ruling precedent — a completed trip record, and
   * any live display of who the rider was already resolves through the
   * anonymized `User` row, same as `Review`).
   *
   * `Conversation.subject` is NO LONGER on this list — see
   * ACCT-DELETE-PII-REMNANTS below: scrubbed, but only for conversations
   * this account itself created (`createdById`), never for one it merely
   * participates in, which would rewrite the subject line the still-active
   * counterparty sees for their own open thread.
   *
   * `Session.userAgent`/`ipAddress` is ALSO no longer on this list, and
   * neither is `AuditLog.ipAddress` on a row this account appears in as
   * actor or target — both used to be treated as security/audit retention
   * with "the same standing as AuditLog" justifying leaving them. Stanley's
   * walk found 5/5 revoked sessions and 9/23 of this account's own audit
   * rows still carrying a real IP after deletion, and the owner ruled it a
   * defect: a revoked session or a historical audit row has no remaining
   * reason to say where the deleted person connected from. See
   * ACCT-DELETE-PII-REMNANTS in {@link deleteAccount} for where this is
   * actually scrubbed — AFTER `USER_ACCOUNT_DELETED` itself is written, so
   * that row's own `ipAddress` is caught too, not left as the one
   * exception. The audit ROW is never deleted or rewritten wholesale
   * (apps/api/CLAUDE.md section 7) — only the one `ipAddress` field inside
   * it is nulled, the same scoped exception this method makes for
   * `Conversation.subject`'s copy inside `CONVERSATION_CREATED`'s payload.
   *
   * Returns every storage key this pass orphaned, EACH PAIRED WITH THE
   * BUCKET IT WAS ACTUALLY UPLOADED TO, so the caller deletes the actual
   * objects AFTER the transaction commits — best-effort, same pattern as the
   * avatar cleanup in {@link deleteAccount} and {@link removeAvatar}.
   * ACCT-DELETE-STORAGE-OBJECTS: this list is a genuine MIX of private
   * (identity documents, driver/job-seeker photos) and public (vendor/
   * employer/agency/agent logos, banners and photos) keys — `deleteObject`'s
   * `visibility` argument is required precisely so this method cannot get
   * away with tagging all of them 'private' and silently missing the public
   * ones.
   */
  private async anonymizePersonalData(
    tx: Prisma.TransactionClient,
    userId: string,
  ): Promise<Array<{ key: string; visibility: Visibility }>> {
    const orphanedKeys: Array<{ key: string; visibility: Visibility }> = [];

    await tx.savedAddress.deleteMany({ where: { userId } });

    // ACCT-DELETE-STALE-MANAGER-VOTE (data hygiene half): end this account's
    // own terminal-company membership(s) rather than leaving a deleted
    // person sitting in a company's team list as an ACTIVE MANAGER/OPERATOR.
    // `liveResponsibilities` already refused above if this account was the
    // company's only active manager, so any membership still ACTIVE here is
    // safe to end. This is NOT the load-bearing fix for the stale-vote gap
    // (that is `liveResponsibilities`'s own `user: { status: ... }` filter,
    // above) — it closes the same gap at the source, for any OTHER path
    // that counts active memberships without checking the member's own
    // user status, same convention `TerminalCompanyService.staffDeactivateMember`
    // already uses (`status: 'ENDED', endedAt: new Date()`).
    await tx.terminalCompanyMember.updateMany({
      where: { userId, status: 'ACTIVE' },
      data: { status: 'ENDED', endedAt: new Date() },
    });

    // TERMINAL-MANAGER-FLOOR-STALE-VOTE, hygiene fold-in: a deleted
    // super-admin's own UserRole row otherwise stays APPROVED forever.
    // Harmless to the anti-lockout guard above and to countActiveManagers'
    // sibling guard in terminal.service.ts — both already filter on this
    // user's own `status` — but the row still asserts a false "approved,
    // active admin" fact about a deactivated account. Same convention as
    // the terminal-membership end above and as `AdminService`'s own
    // role-status transition (admin.service.ts): REVOKED + revokedAt.
    await tx.userRole.updateMany({
      where: { userId, roleCode: 'SUPER_ADMIN', status: 'APPROVED' },
      data: { status: 'REVOKED', revokedAt: new Date(), statusReason: 'Account deleted.' },
    });

    const driver = await tx.driverProfile.findUnique({
      where: { userId },
      select: { id: true, profilePhotoKey: true },
    });
    if (driver) {
      if (driver.profilePhotoKey) orphanedKeys.push({ key: driver.profilePhotoKey, visibility: 'private' });
      await tx.driverProfile.update({
        where: { id: driver.id },
        data: {
          legalName: 'Deleted Driver',
          displayName: 'Deleted Driver',
          phone: 'REMOVED',
          homeAddress: null,
          latitude: null,
          longitude: null,
          emergencyContactName: null,
          emergencyContactPhone: null,
          licenceNumber: `DELETED-${driver.id}`,
          profilePhotoKey: null,
          applicantNotes: null,
          isActive: false,
          availability: 'OFFLINE',
        },
      });
      const vehicles = await tx.driverVehicle.findMany({
        where: { driverProfileId: driver.id },
        select: { id: true, photoKeys: true },
      });
      for (const vehicle of vehicles) {
        orphanedKeys.push(...vehicle.photoKeys.map((key) => ({ key, visibility: 'private' as const })));
        await tx.driverVehicle.update({
          where: { id: vehicle.id },
          data: {
            licencePlate: `DELETED-${vehicle.id}`,
            registrationNumber: null,
            insuranceProvider: null,
            insurancePolicyNumber: null,
            photoKeys: [],
          },
        });
      }
    }

    const passengerDriver = await tx.passengerDriverProfile.findUnique({
      where: { userId },
      select: { id: true, profilePhotoKey: true },
    });
    if (passengerDriver) {
      if (passengerDriver.profilePhotoKey) orphanedKeys.push({ key: passengerDriver.profilePhotoKey, visibility: 'private' });
      await tx.passengerDriverProfile.update({
        where: { id: passengerDriver.id },
        data: {
          legalName: 'Deleted Driver',
          displayName: 'Deleted Driver',
          phone: 'REMOVED',
          homeAddress: null,
          latitude: null,
          longitude: null,
          emergencyContactName: null,
          emergencyContactPhone: null,
          licenceNumber: `DELETED-${passengerDriver.id}`,
          profilePhotoKey: null,
          applicantNotes: null,
          isActive: false,
          availability: 'OFFLINE',
        },
      });
      // PassengerVehicle: the schema's own comment says it "mirrors
      // DriverVehicle's approval/registration/insurance shape" -- and
      // DriverVehicle gets exactly this treatment above. Only the
      // ownerDriverProfileId path: this is the ONE vehicle this driver
      // personally owns, the passenger-transport equivalent of the
      // single DriverVehicle a delivery driver owns. A vehicle reached
      // instead via providerProfileId is a FLEET asset a provider makes
      // available to potentially several drivers at once (see
      // PassengerFleetAffiliation) -- other, still-active drivers may be
      // assigned to it right now, so it is deliberately NOT touched here
      // even when the provider itself is the account being deleted (see
      // MDF-949's PR body for why that is reported, not fixed, in this
      // card).
      const ownedPassengerVehicles = await tx.passengerVehicle.findMany({
        where: { ownerDriverProfileId: passengerDriver.id },
        select: { id: true, photoKeys: true },
      });
      for (const vehicle of ownedPassengerVehicles) {
        orphanedKeys.push(...vehicle.photoKeys.map((key) => ({ key, visibility: 'private' as const })));
        await tx.passengerVehicle.update({
          where: { id: vehicle.id },
          data: {
            licencePlate: `DELETED-${vehicle.id}`,
            registrationNumber: null,
            insuranceProvider: null,
            insurancePolicyNumber: null,
            photoKeys: [],
          },
        });
      }
    }

    const jobSeeker = await tx.jobSeekerProfile.findUnique({
      where: { userId },
      select: { id: true, photoKey: true },
    });
    if (jobSeeker) {
      if (jobSeeker.photoKey) orphanedKeys.push({ key: jobSeeker.photoKey, visibility: 'private' });
      await tx.jobSeekerProfile.update({
        where: { id: jobSeeker.id },
        // ACCT-DELETE-PII-REMNANTS: headline/summary were left on purpose in
        // every prior round (free text that might contain a harmless
        // sentence, not obviously PII) — Stanley's full-database walk found
        // preferredName/contactPhone cleared on this SAME row while these
        // two were not, which is the tell this was an oversight on the exact
        // table this method already knows, not a considered policy. Owner
        // ruling: "do not unnecessarily retain personally identifying
        // information" — free text the person wrote is exactly that.
        data: { preferredName: 'Deleted', legalName: null, contactEmail: null, contactPhone: null, photoKey: null, headline: null, summary: null },
      });
    }

    // ACCT-DELETE-STORAGE-OBJECTS: logoKey/bannerKey were never anonymized at
    // all before this — the business's own public-bucket branding images
    // outlived the person who uploaded them, with no DB row or storage
    // cleanup pointing back at them. Both are PUBLIC-bucket keys (schema.prisma).
    const employer = await tx.employerProfile.findUnique({
      where: { userId },
      select: { id: true, logoKey: true, bannerKey: true },
    });
    if (employer) {
      if (employer.logoKey) orphanedKeys.push({ key: employer.logoKey, visibility: 'public' });
      if (employer.bannerKey) orphanedKeys.push({ key: employer.bannerKey, visibility: 'public' });
      await tx.employerProfile.update({
        where: { id: employer.id },
        data: { contactEmail: `deleted-${employer.id}@deleted.bmpl.internal`, contactPhone: null, logoKey: null, bannerKey: null },
      });
    }

    const propertyOwner = await tx.propertyOwnerProfile.findUnique({ where: { userId }, select: { id: true } });
    if (propertyOwner) {
      await tx.propertyOwnerProfile.update({
        where: { id: propertyOwner.id },
        data: { legalName: 'Deleted Owner', displayName: null, phone: null, email: null },
      });
    }

    const agent = await tx.realEstateAgentProfile.findUnique({
      where: { userId },
      select: { id: true, photoKey: true },
    });
    if (agent) {
      // RealEstateAgentProfile.photoKey is a PUBLIC-bucket key — see schema.prisma.
      if (agent.photoKey) orphanedKeys.push({ key: agent.photoKey, visibility: 'public' });
      await tx.realEstateAgentProfile.update({
        where: { id: agent.id },
        data: { displayName: 'Deleted Agent', legalName: null, phone: null, email: null, photoKey: null, isActive: false },
      });
    }

    const agency = await tx.agencyProfile.findUnique({
      where: { managerUserId: userId },
      select: { id: true, logoKey: true, bannerKey: true },
    });
    if (agency) {
      if (agency.logoKey) orphanedKeys.push({ key: agency.logoKey, visibility: 'public' });
      if (agency.bannerKey) orphanedKeys.push({ key: agency.bannerKey, visibility: 'public' });
      await tx.agencyProfile.update({
        where: { id: agency.id },
        data: { contactEmail: `deleted-agency-${agency.id}@deleted.bmpl.internal`, contactPhone: null, logoKey: null, bannerKey: null },
      });
    }

    const vendorForLocations = await tx.vendorProfile.findUnique({
      where: { userId },
      select: { id: true, logoKey: true, bannerKey: true },
    });
    if (vendorForLocations) {
      if (vendorForLocations.logoKey) orphanedKeys.push({ key: vendorForLocations.logoKey, visibility: 'public' });
      if (vendorForLocations.bannerKey) orphanedKeys.push({ key: vendorForLocations.bannerKey, visibility: 'public' });
      await tx.vendorProfile.update({
        where: { id: vendorForLocations.id },
        data: { contactEmail: `deleted-${vendorForLocations.id}@deleted.bmpl.internal`, contactPhone: null, logoKey: null, bannerKey: null },
      });
      await tx.vendorLocation.updateMany({
        where: { vendorProfileId: vendorForLocations.id },
        data: { addressLine1: 'Address removed', addressLine2: null, latitude: null, longitude: null, pickupInstructions: null },
      });
    }

    const passengerProviderForAnon = await tx.passengerProviderProfile.findUnique({
      where: { userId },
      select: { id: true, logoKey: true },
    });
    if (passengerProviderForAnon) {
      if (passengerProviderForAnon.logoKey) {
        orphanedKeys.push({ key: passengerProviderForAnon.logoKey, visibility: 'public' });
      }
      await tx.passengerProviderProfile.update({
        where: { id: passengerProviderForAnon.id },
        data: {
          contactEmail: `deleted-${passengerProviderForAnon.id}@deleted.bmpl.internal`,
          contactPhone: null,
          addressLine1: null,
          operatingLicenceNumber: null,
          logoKey: null,
        },
      });
    }

    const shippingProviderForAnon = await tx.shippingProviderProfile.findUnique({ where: { userId }, select: { id: true } });
    if (shippingProviderForAnon) {
      await tx.shippingProviderProfile.update({
        where: { id: shippingProviderForAnon.id },
        data: {
          contactEmail: `deleted-${shippingProviderForAnon.id}@deleted.bmpl.internal`,
          contactPhone: null,
          addressLine1: null,
          operatingLicenceNumber: null,
        },
      });
    }

    // RoleApplicationDocument: across every application this account ever
    // submitted, not just the live profile it ended up with — see the doc
    // comment above for why storageKey/label are handled this way.
    const roleApplicationIds = (await tx.roleApplication.findMany({ where: { userId }, select: { id: true } })).map((a) => a.id);
    if (roleApplicationIds.length > 0) {
      const documents = await tx.roleApplicationDocument.findMany({
        where: { applicationId: { in: roleApplicationIds } },
        select: { id: true, storageKey: true },
      });
      for (const doc of documents) {
        orphanedKeys.push({ key: doc.storageKey, visibility: 'private' });
        await tx.roleApplicationDocument.update({ where: { id: doc.id }, data: { storageKey: `deleted-${doc.id}`, label: null } });
      }
    }

    // JobSeekerResume: the CV itself, a separate table from JobSeekerProfile.
    if (jobSeeker) {
      const resumes = await tx.jobSeekerResume.findMany({ where: { profileId: jobSeeker.id }, select: { id: true, storageKey: true } });
      for (const resume of resumes) {
        orphanedKeys.push({ key: resume.storageKey, visibility: 'private' });
        await tx.jobSeekerResume.update({ where: { id: resume.id }, data: { storageKey: `deleted-${resume.id}`, label: 'Removed' } });
      }
    }

    // PropertyDocument: only via listings this user OWNS (propertyOwnerProfile),
    // never via listings they merely agent — see the doc comment above for why.
    if (propertyOwner) {
      const ownedListingIds = (
        await tx.propertyListing.findMany({ where: { ownerProfileId: propertyOwner.id }, select: { id: true } })
      ).map((l) => l.id);
      if (ownedListingIds.length > 0) {
        const propertyDocs = await tx.propertyDocument.findMany({
          where: { listingId: { in: ownedListingIds } },
          select: { id: true, storageKey: true },
        });
        for (const doc of propertyDocs) {
          orphanedKeys.push({ key: doc.storageKey, visibility: 'private' });
          await tx.propertyDocument.update({ where: { id: doc.id }, data: { storageKey: `deleted-${doc.id}`, label: null } });
        }
      }
    }

    // ACCT-DELETE-PII-REMNANTS: free text THIS account itself authored, not
    // the counterparty's half of a shared record — the same line the
    // existing doc comment already draws for Message/Conversation, just
    // drawn on the right side of it. A support message this account sent
    // (including one containing a phone number the person typed into it)
    // is this account's own words, not the other party's — scoped by
    // senderId, never a whole conversation's worth of the OTHER side's
    // messages. `type: 'USER'` only: a SYSTEM message has no senderId and is
    // not this account's free text to begin with.
    await tx.message.updateMany({
      where: { senderId: userId, type: 'USER' },
      data: { body: '[removed]' },
    });
    // Conversation.subject is typically authored by whoever OPENED the
    // conversation (createdById) — scoped the same way, not swept for every
    // conversation this account merely participates in, which would also
    // rewrite the subject line as the counterparty sees it for a thread they
    // are still an active party to.
    const ownConversations = await tx.conversation.findMany({ where: { createdById: userId }, select: { id: true, subject: true } });
    if (ownConversations.length > 0) {
      const ownConversationIds = ownConversations.map((c) => c.id);
      await tx.conversation.updateMany({ where: { id: { in: ownConversationIds } }, data: { subject: null } });
      // The subject was also copied into CONVERSATION_CREATED's own audit
      // payload at the time — clearing the conversation row alone leaves
      // that copy behind. The audit ROW stays (never delete/rewrite an audit
      // record, apps/api/CLAUDE.md section 7) — only the one PII-bearing key
      // inside its newValue is redacted, same exception this method already
      // makes for ipAddress below, for the same owner ruling.
      const ownConversationIdSet = new Set(ownConversationIds);
      const createdAudits = await tx.auditLog.findMany({
        where: { action: 'CONVERSATION_CREATED', actorId: userId },
        select: { id: true, newValue: true },
      });
      for (const row of createdAudits) {
        const nv = row.newValue as Record<string, unknown> | null;
        if (nv && 'subject' in nv && typeof nv.conversationId === 'string' && ownConversationIdSet.has(nv.conversationId)) {
          await tx.auditLog.update({ where: { id: row.id }, data: { newValue: { ...nv, subject: null } } });
        }
      }

      // ACCT-DELETE-SYSTEM-MESSAGE-SUBJECT: the subject above is also copied,
      // verbatim, into the conversation-start SYSTEM message's own body
      // (`ensureConversation`'s `Conversation started — ${label}.`, seeded
      // atomically with the conversation row — always that conversation's
      // very first message). The USER-message sweep above is correctly
      // scoped by `senderId` so it never touches a counterparty's replies —
      // but a SYSTEM message has no senderId, so that same scoping is
      // exactly what let this copy of the subject through untouched.
      // Narrowed the same way the owner drew the line for the subject
      // itself: only conversations this account created, only the one that
      // actually had a subject to leak, only that conversation's first
      // message, and only if it still literally carries that subject text —
      // never a second SYSTEM message, never anything from the counterparty.
      for (const conv of ownConversations) {
        if (!conv.subject) continue;
        const first = await tx.message.findFirst({
          where: { conversationId: conv.id },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          select: { id: true, type: true, body: true },
        });
        if (first && first.type === 'SYSTEM' && first.body.includes(conv.subject)) {
          await tx.message.update({ where: { id: first.id }, data: { body: first.body.replaceAll(conv.subject, '[removed]') } });
        }
      }
    }

    return orphanedKeys;
  }

  /**
   * Live, hand-off-worthy responsibilities that must block deletion — each
   * entry is a complete, honest explanation of what to do first, per
   * MDF-924's requirement that a refusal here is a real response, not a
   * silent failure.
   *
   * Driver/vendor/terminal/passenger-driver checks, each with a concrete,
   * pre-existing mechanism behind it (no invented business floor):
   *
   * - Terminal company: the SAME last-active-manager floor
   *   `assertManagerFloorHolds` enforces in `terminal.service.ts` — read
   *   here directly rather than calling into that module, which is outside
   *   this card's file boundary. If this ever drifts from that floor's own
   *   definition, fix `terminal.service.ts` first and mirror it here.
   * - Vendor: an open VendorOrder (not yet PICKED_UP or CANCELLED) depends
   *   on the vendor actually doing something next.
   * - Driver (DELIVERY_DRIVER): a committed-but-unfinished marketplace
   *   OrderDelivery or shipping ShipmentLeg (accepted, not yet
   *   delivered/cancelled/declined).
   * - Driver (PASSENGER_DRIVER): the identical shape applied to the separate
   *   passenger-transport vertical — a PassengerTrip the driver has taken on
   *   (ASSIGNED/EN_ROUTE_TO_PICKUP/IN_PROGRESS) but not yet completed,
   *   cancelled or exceptioned. A passenger mid-trip is the same hand-off
   *   problem as a parcel mid-delivery, just a different table.
   * - CUSTOMER with an in-flight order or shipment (acceptance round 2): an
   *   open VendorOrder/OrderDelivery, or a Shipment not yet DRAFT/DELIVERED/
   *   CANCELLED/RETURNED, where THIS account is the customer who placed it.
   *   The delivery or shipment keeps moving either way, but the person who
   *   has to read out a pickup or delivery code could no longer sign in.
   *   Checked for the customer, not the recipient — a shipment's claimed
   *   recipient deleting their own account is a different, unaddressed
   *   case, not guessed at here.
   * - Passenger operator with an open booking (REQUESTED/CONFIRMED): the
   *   same count-based shape as the vendor open-order check, substituting
   *   PassengerBooking for VendorOrder — structurally identical, so treated
   *   the same rather than left as a gap.
   * - Employer with an applicant still awaiting a decision: the same shape
   *   again, substituting JobApplication for VendorOrder.
   * - Shipping-carrier owner (MDF-933, owner ruling 2026-11-28): the last
   *   ACTIVE OWNER `ShippingProviderMember` of a carrier may not delete
   *   their account. Unlike the terminal MANAGER floor there is no
   *   existing `assertManagerFloorHolds`-shaped guard to call into — this
   *   IS that guard's carrier-side mirror, built on the owner's explicit
   *   instruction rather than inferred. The escape hatch is real, not
   *   invented: `addMember` already lets an administrator add a second
   *   OWNER row to the same carrier (`shipping-provider.service.ts`'s
   *   `addMember`), so "ask an administrator to add another owner" is a
   *   path that exists today, not a feature this card would need to build.
   *
   * Two checks are of a DIFFERENT KIND and are NOT business floors:
   *
   * - Wallet funds, a hold or an escrow balance (acceptance round 2):
   *   refuses rather than sweeps, transfers or zeroes anything — moving
   *   money to tidy up a deletion would itself be a financial transaction,
   *   out of bounds here exactly as real-money movement is everywhere else
   *   in this codebase (root CLAUDE.md §4). The only safe direction is
   *   refusal; there is no mechanism in this card's scope that could clear
   *   it instead.
   * - The last-super-admin guard: there is no last-admin *business* rule
   *   anywhere in this codebase (checked `AdminPermissionGrant`/`UserRole`
   *   before deciding not to invent one) — but deleting the only remaining
   *   SUPER_ADMIN is an IRREVERSIBLE platform state (nobody left who can
   *   grant admin access to anyone, including back to this same person),
   *   whereas refusing it is recoverable in one step (promote another
   *   SUPER_ADMIN, then delete). This is an anti-lockout guard against an
   *   asymmetric, irreversible outcome, not a judgment about how many
   *   admins the business should have.
   *
   * Deliberately does NOT check (surveyed, not guessed — acceptance round
   * 2 asked for the survey explicitly):
   *
   * - An "operator" floor (terminal OPERATOR has no floor in
   *   `assertManagerFloorHolds` either — only MANAGER count matters —
   *   mirroring how `staffDeactivateMember` already treats the two
   *   differently).
   */
  private async liveResponsibilities(userId: string): Promise<string[]> {
    const reasons: string[] = [];

    const managerMemberships = await this.prisma.terminalCompanyMember.findMany({
      where: { userId, status: 'ACTIVE', memberRole: 'MANAGER' },
      select: { terminalCompanyId: true, terminalCompany: { select: { businessName: true } } },
    });
    for (const membership of managerMemberships) {
      // ACCT-DELETE-STALE-MANAGER-VOTE: a deleted manager's own membership
      // row is left at status ACTIVE (see the end-membership write below) —
      // without the `user` filter, a second deleted manager's stale row
      // would itself count as "another active manager" and let the LAST
      // real one through. Stanley proved this: two managers, delete one
      // (allowed, correctly), then delete the other — also allowed, leaving
      // the company with zero live managers. The deleted user's own row is
      // never excluded from this count by `userId: { not: userId }` alone,
      // because by the time a THIRD manager asks "is anyone else active",
      // the first deleted manager is a DIFFERENT userId that still reads
      // ACTIVE. `status: { not: 'DEACTIVATED' }`, not `'ACTIVE'`, to leave a
      // merely SUSPENDED user's own standing exactly as ambiguous/unaffected
      // as it already was — this fixes the deletion-specific gap only.
      const otherActiveManagers = await this.prisma.terminalCompanyMember.count({
        where: {
          terminalCompanyId: membership.terminalCompanyId,
          status: 'ACTIVE',
          memberRole: 'MANAGER',
          userId: { not: userId },
          user: { status: { not: 'DEACTIVATED' } },
        },
      });
      if (otherActiveManagers === 0) {
        reasons.push(
          `You are the only active manager of "${membership.terminalCompany.businessName}". Promote another manager, or ask an administrator to end your membership, before deleting your account.`,
        );
      }
    }

    // MDF-933: the carrier-side mirror of the manager floor above. There is
    // no self-serve or admin path that ends or demotes an OWNER row
    // (`shipping-provider.service.ts`'s `addMember`/`endMember` both refuse
    // to touch one), so unlike a terminal manager this floor can never be
    // cleared by removing the sole owner — only by adding another one.
    const carrierOwnerships = await this.prisma.shippingProviderMember.findMany({
      where: { userId, status: 'ACTIVE', memberRole: 'OWNER' },
      select: { providerProfileId: true, providerProfile: { select: { businessName: true } } },
    });
    for (const ownership of carrierOwnerships) {
      // Same stale-row shape as ACCT-DELETE-STALE-MANAGER-VOTE above: a
      // deleted owner's own membership row is left ACTIVE (deletion never
      // touches ShippingProviderMember), so it must not count as "someone
      // else can still act for this carrier."
      const otherActiveOwners = await this.prisma.shippingProviderMember.count({
        where: {
          providerProfileId: ownership.providerProfileId,
          status: 'ACTIVE',
          memberRole: 'OWNER',
          userId: { not: userId },
          user: { status: { not: 'DEACTIVATED' } },
        },
      });
      if (otherActiveOwners === 0) {
        reasons.push(
          `You are the only owner of carrier "${ownership.providerProfile.businessName}". Ask an administrator to add another owner before deleting your account.`,
        );
      }
    }

    const vendor = await this.prisma.vendorProfile.findUnique({
      where: { userId },
      select: { id: true, businessName: true },
    });
    if (vendor) {
      const openOrders = await this.prisma.vendorOrder.count({
        where: { vendorProfileId: vendor.id, ...vendorOrderStillOpenWhere },
      });
      if (openOrders > 0) {
        reasons.push(
          `Your storefront "${vendor.businessName}" has ${openOrders} order${openOrders === 1 ? '' : 's'} awaiting fulfillment. Complete or cancel ${openOrders === 1 ? 'it' : 'them'} before deleting your account.`,
        );
      }
    }

    const driver = await this.prisma.driverProfile.findUnique({
      where: { userId },
      select: { id: true },
    });
    if (driver) {
      const [activeDeliveries, activeLegs] = await Promise.all([
        this.prisma.orderDelivery.count({
          where: { assignedDriverProfileId: driver.id, status: { in: LIVE_DRIVER_STATUSES } },
        }),
        this.prisma.shipmentLeg.count({
          where: { assignedDriverProfileId: driver.id, courierStatus: { in: LIVE_DRIVER_STATUSES } },
        }),
      ]);
      const activeCount = activeDeliveries + activeLegs;
      if (activeCount > 0) {
        reasons.push(
          `You have ${activeCount} delivery or shipment job${activeCount === 1 ? '' : 's'} in progress. Complete or hand ${activeCount === 1 ? 'it' : 'them'} off before deleting your account.`,
        );
      }
    }

    const passengerDriver = await this.prisma.passengerDriverProfile.findUnique({
      where: { userId },
      select: { id: true },
    });
    if (passengerDriver) {
      const activeTrips = await this.prisma.passengerTrip.count({
        where: { driverProfileId: passengerDriver.id, status: { in: LIVE_PASSENGER_TRIP_STATUSES } },
      });
      if (activeTrips > 0) {
        reasons.push(
          `You have ${activeTrips} passenger trip${activeTrips === 1 ? '' : 's'} in progress. Complete or hand ${activeTrips === 1 ? 'it' : 'them'} off before deleting your account.`,
        );
      }
    }

    // Anti-lockout guard, not a business floor — see the doc comment above.
    const ownRole = await this.prisma.userRole.findUnique({
      where: { userId_roleCode: { userId, roleCode: 'SUPER_ADMIN' } },
      select: { status: true },
    });
    if (ownRole?.status === 'APPROVED') {
      // Same sibling gap as the manager count above: a deleted super-admin's
      // own UserRole row is left at status APPROVED (deletion never touches
      // UserRole), so without the `user` filter a ghost admin would count
      // as "someone else can still grant access" forever.
      const otherSuperAdmins = await this.prisma.userRole.count({
        where: { roleCode: 'SUPER_ADMIN', status: 'APPROVED', userId: { not: userId }, user: { status: { not: 'DEACTIVATED' } } },
      });
      if (otherSuperAdmins === 0) {
        reasons.push(
          'You are the only active super-admin. Deleting your account would leave the platform with no one able to grant admin access, and nobody inside the product could undo that. Grant super-admin to another account first, then delete yours.',
        );
      }
    }

    // CUSTOMER with an in-flight order — checked across every order THIS
    // account placed, not the vendor's own (already checked above). Reuses
    // vendorOrderStillOpenWhere (PENDING/PREPARING/not-yet-terminal
    // READY_FOR_PICKUP) plus one more combination that doesn't occur in
    // practice today but is kept to match the status machine's intent:
    // VendorOrder.status itself at PICKED_UP with an OrderDelivery still
    // moving (LIVE_DRIVER_STATUSES) would also count, if it ever happens.
    // ACCT-DELETE-DELIVERY-BLOCKS: this comment previously said a
    // READY_FOR_PICKUP vendor-order was always "still with the vendor" —
    // true for PICKUP, false for DELIVERY, where it never leaves
    // READY_FOR_PICKUP at all. See vendorOrderStillOpenWhere's own comment.
    const inFlightOrders = await this.prisma.vendorOrder.count({
      where: {
        order: { userId },
        OR: [vendorOrderStillOpenWhere, { status: 'PICKED_UP', delivery: { status: { in: LIVE_DRIVER_STATUSES } } }],
      },
    });
    if (inFlightOrders > 0) {
      reasons.push(
        `You have ${inFlightOrders} order${inFlightOrders === 1 ? '' : 's'} still being fulfilled or delivered. Wait for ${inFlightOrders === 1 ? 'it' : 'them'} to finish before deleting your account.`,
      );
    }

    // CUSTOMER with an in-flight shipment — same reasoning, the Shipment
    // table. Checked on customerUserId (who booked it), not recipientUserId
    // (who is receiving it) — see the doc comment above for why.
    const inFlightShipments = await this.prisma.shipment.count({
      where: { customerUserId: userId, status: { in: LIVE_SHIPMENT_STATUSES } },
    });
    if (inFlightShipments > 0) {
      reasons.push(
        `You have ${inFlightShipments} shipment${inFlightShipments === 1 ? '' : 's'} still moving. Wait for ${inFlightShipments === 1 ? 'it' : 'them'} to finish before deleting your account.`,
      );
    }

    // Wallet funds, a hold or an escrow balance — refuse, never sweep. See
    // the doc comment above: moving the money to clear this would itself be
    // a financial transaction, out of bounds here. Trusting
    // `cachedBalanceMinor` rather than re-summing the ledger is safe: it is
    // only ever written inside the SAME transaction as the ledger entries
    // that justify it (`WalletService.postTransaction`, the one and only
    // place a transaction posts), so it cannot be stale relative to the
    // ledger it mirrors.
    const walletAccounts = await this.prisma.walletAccount.findMany({
      where: { userId },
      select: { id: true, cachedBalanceMinor: true },
    });
    const hasBalance = walletAccounts.some((a) => a.cachedBalanceMinor !== 0n);
    let hasOpenHold = false;
    if (walletAccounts.length > 0) {
      const openHolds = await this.prisma.walletHold.count({
        where: {
          walletAccountId: { in: walletAccounts.map((a) => a.id) },
          status: { in: OPEN_WALLET_HOLD_STATUSES },
        },
      });
      hasOpenHold = openHolds > 0;
    }
    if (hasBalance || hasOpenHold) {
      // Acceptance round 3: the previous copy told the person to "withdraw"
      // — there is no withdrawal, payout or refund-to-source route anywhere
      // in this product (root CLAUDE.md §4/§8), so that instruction could
      // never be followed. State the blocking fact only; do not promise a
      // route that does not exist. The permanent handling of a stranded
      // non-zero balance (e.g. self-service UAT test credit with nowhere to
      // go) is an owner decision, not something to guess at here.
      reasons.push(
        'Your wallet still holds funds, a hold, or an escrow balance, and this account cannot be deleted while it does. This product has no way to remove funds from a wallet today.',
      );
    }

    // Passenger operator with an open booking, a scheduled/in-progress
    // departure, or an affiliated active fleet driver —
    // ACCT-DEL-PASSENGER-PROVIDER-NO-FLEET-REFUSAL. The open-booking check
    // (same shape as the vendor open-order check above, substituting
    // PassengerBooking for VendorOrder) misses two real shapes: a trip with
    // zero riders booked yet is still a real commitment the moment it is
    // SCHEDULED, not only once someone books a seat; and a fleet driver's
    // own standing has nothing to do with bookings at all — this account is
    // the one holder its PassengerFleetAffiliation names, the same "someone
    // else depends on this row" reasoning the terminal-company
    // manager-floor and super-admin anti-lockout guards above already
    // apply, just never extended here until now.
    const passengerProvider = await this.prisma.passengerProviderProfile.findUnique({
      where: { userId },
      select: { id: true, businessName: true },
    });
    if (passengerProvider) {
      const [openBookings, openTrips, activeFleetDrivers] = await Promise.all([
        this.prisma.passengerBooking.count({
          where: { status: { in: OPEN_PASSENGER_BOOKING_STATUSES }, trip: { providerProfileId: passengerProvider.id } },
        }),
        this.prisma.passengerTrip.count({
          where: { providerProfileId: passengerProvider.id, status: { in: OPEN_PASSENGER_PROVIDER_TRIP_STATUSES } },
        }),
        this.prisma.passengerFleetAffiliation.count({
          where: { providerProfileId: passengerProvider.id, status: 'ACCEPTED' },
        }),
      ]);
      if (openBookings > 0) {
        reasons.push(
          `Your transport operator "${passengerProvider.businessName}" has ${openBookings} booking${openBookings === 1 ? '' : 's'} still open. Complete or cancel ${openBookings === 1 ? 'it' : 'them'} before deleting your account.`,
        );
      }
      if (openTrips > 0) {
        reasons.push(
          `Your transport operator "${passengerProvider.businessName}" has ${openTrips} scheduled or in-progress departure${openTrips === 1 ? '' : 's'}. Complete or cancel ${openTrips === 1 ? 'it' : 'them'} before deleting your account.`,
        );
      }
      if (activeFleetDrivers > 0) {
        reasons.push(
          `Your transport operator "${passengerProvider.businessName}" has ${activeFleetDrivers} affiliated fleet driver${activeFleetDrivers === 1 ? '' : 's'}. End ${activeFleetDrivers === 1 ? 'their affiliation' : 'their affiliations'} before deleting your account.`,
        );
      }
    }

    // Employer with an applicant still awaiting a decision — same shape
    // again, substituting JobApplication for VendorOrder.
    const employerForCheck = await this.prisma.employerProfile.findUnique({
      where: { userId },
      select: { id: true, companyName: true },
    });
    if (employerForCheck) {
      const openApplicants = await this.prisma.jobApplication.count({
        where: { status: { in: OPEN_JOB_APPLICATION_STATUSES }, job: { employerProfileId: employerForCheck.id } },
      });
      if (openApplicants > 0) {
        reasons.push(
          `"${employerForCheck.companyName}" has ${openApplicants} applicant${openApplicants === 1 ? '' : 's'} still awaiting a decision. Resolve ${openApplicants === 1 ? 'their application' : 'their applications'} before deleting your account.`,
        );
      }
    }

    return reasons;
  }

  /**
   * Resolve a user's approved picture to a short-lived signed storage URL, for the
   * public `GET /users/:id/avatar` redirect. Returns null for every state other
   * than APPROVED, so a pending or rejected image is never served to anyone.
   */
  async approvedAvatarDownloadUrl(userId: string): Promise<string | null> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { avatarKey: true, avatarStatus: true, avatarModerated: true, status: true },
    });
    if (!user) throw new NotFoundException('User not found.');
    // A suspended account's face stops being shown alongside its activity.
    if (user.status !== 'ACTIVE') return null;
    if (user.avatarStatus !== 'APPROVED' || !user.avatarKey) return null;
    // Cosmetic customer avatars are not public. Enforced HERE as well as in
    // publicAvatarUrl: the serializers decide what to link, this decides what is
    // actually served, so a stale or hand-built URL cannot leak one either.
    if (!user.avatarModerated) return null;
    return this.signedOrNull(user.avatarKey);
  }

  // ---- Admin moderation -----------------------------------------------------

  /** Pictures awaiting a human decision, oldest submission first. */
  async avatarQueue(limit = 100) {
    const rows = await this.prisma.user.findMany({
      where: { avatarStatus: 'PENDING', avatarPendingKey: { not: null } },
      orderBy: { avatarSubmittedAt: 'asc' },
      take: limit,
      select: {
        id: true,
        email: true,
        firstName: true,
        lastName: true,
        avatarPendingKey: true,
        avatarFaceScore: true,
        avatarSubmittedAt: true,
        roles: { where: { status: 'APPROVED' }, select: { roleCode: true } },
      },
    });
    return Promise.all(
      rows.map(async (r) => ({
        userId: r.id,
        email: r.email,
        name: `${r.firstName} ${r.lastName}`,
        // Signed so an admin can actually look at the image they are judging.
        imageUrl: await this.signedOrNull(r.avatarPendingKey!),
        faceScore: r.avatarFaceScore,
        submittedAt: r.avatarSubmittedAt,
        roles: r.roles.map((role) => role.roleCode),
        // Surfaced so reviewers know which queue items block someone's work.
        requiresAvatar: r.roles.some((role) => roleRequiresAvatar(role.roleCode)),
      })),
    );
  }

  /** Publish a pending picture. */
  async approveAvatar(userId: string, adminId: string): Promise<void> {
    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: { avatarPendingKey: true },
    });
    if (!user.avatarPendingKey) {
      throw new BadRequestException('This user has no profile picture awaiting review.');
    }
    const previousKey = await this.replaceApprovedAvatar(userId, user.avatarPendingKey, null, adminId);
    await this.deleteQuietly(previousKey, 'private');
    await this.audit.record({ action: 'AVATAR_APPROVED', actorId: adminId, targetUserId: userId });
  }

  /** Reject a pending picture; any previously approved one is left untouched. */
  async rejectAvatar(userId: string, adminId: string, reason?: string): Promise<void> {
    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: { avatarPendingKey: true, avatarKey: true },
    });
    if (!user.avatarPendingKey) {
      throw new BadRequestException('This user has no profile picture awaiting review.');
    }
    await this.prisma.user.update({
      where: { id: userId },
      data: {
        avatarPendingKey: null,
        // Falling back to an earlier approved picture is APPROVED, not REJECTED —
        // the user still has a live photo and shouldn't be told otherwise.
        avatarStatus: user.avatarKey ? 'APPROVED' : 'REJECTED',
        avatarRejectedReason: reason || AVATAR_REJECTION_REASONS.ADMIN_REJECTED,
        avatarReviewedAt: new Date(),
        avatarReviewedById: adminId,
      },
    });
    await this.deleteQuietly(user.avatarPendingKey, 'private');
    await this.audit.record({
      action: 'AVATAR_REJECTED',
      actorId: adminId,
      targetUserId: userId,
      newValue: { reason: reason || AVATAR_REJECTION_REASONS.ADMIN_REJECTED },
    });
  }

  // ---- internals ------------------------------------------------------------

  /** Promote `key` to the live avatar; returns the key it displaced, if any. */
  private async replaceApprovedAvatar(
    userId: string,
    key: string,
    faceScore: number | null,
    reviewedById?: string,
    /** False only for the cosmetic customer path — see publishUnmoderated. */
    moderated = true,
  ): Promise<string | null> {
    const previous = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: { avatarKey: true },
    });
    await this.prisma.user.update({
      where: { id: userId },
      data: {
        avatarKey: key,
        avatarPendingKey: null,
        avatarStatus: 'APPROVED',
        avatarModerated: moderated,
        avatarRejectedReason: null,
        ...(faceScore === null ? {} : { avatarFaceScore: faceScore }),
        avatarSubmittedAt: new Date(),
        avatarReviewedAt: new Date(),
        avatarReviewedById: reviewedById ?? null,
      },
    });
    return previous.avatarKey;
  }

  /**
   * Signed download URL, or null when storage is unavailable. A missing picture
   * must degrade to initials, never to a 500 on a page that merely shows a name.
   */
  /** Avatars are always uploaded to the PRIVATE bucket — see `ingest.image(..., 'private', ...)` above. */
  private async signedOrNull(key: string): Promise<string | null> {
    try {
      return (await this.storage.presignDownload(key, 'private')).url;
    } catch {
      return null;
    }
  }

  /**
   * Best-effort cleanup of a superseded object; failure must not fail the
   * request. Harmless for an avatar — a stray file nobody can find is just
   * wasted storage. NOT harmless for an identity document orphaned by
   * {@link anonymizePersonalData} (acceptance round 4): the database row
   * pointing at it has already been overwritten inside the committed
   * transaction by the time this runs, so a failed delete here leaves a
   * licence photo or a title deed sitting in the private bucket with
   * nothing left to find it by and no way to retry. Log the key so an
   * operator can still purge it by hand — a storage key is not personal
   * data, there is nothing in it to protect by staying silent.
   *
   * ACCT-DELETE-STORAGE-OBJECTS: `visibility` is required, not defaulted to
   * 'private' as it used to be. `anonymizePersonalData`'s orphaned keys are a
   * MIX of private documents/photos and public logos/banners/agent photos —
   * a caller that let this default silently issue every delete against the
   * private bucket would hit a real one (a public key deleted via the
   * private bucket is a 200 that deletes nothing, indistinguishable from a
   * real delete) rather than fail loudly.
   */
  private async deleteQuietly(key: string | null | undefined, visibility: Visibility): Promise<void> {
    if (!key) return;
    try {
      await this.storage.deleteObject(key, visibility);
    } catch (err) {
      this.logger.warn(`Failed to delete orphaned storage object, key=${key}: ${err instanceof Error ? err.message : err}`);
    }
  }
}
