import { randomUUID } from 'node:crypto';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import {
  isAllowedDocumentMime,
  isAllowedProductImageMime,
  MAX_DOCUMENT_BYTES,
  MAX_PROPERTY_IMAGES,
  slugify,
  slugWithSuffix,
  STORAGE_PREFIX,
  type LocationVisibility,
} from '@bmpl/shared';
import type {
  AssignAgentInput,
  CreatePropertyInput,
  PropertyDocumentConfirmInput,
  PropertyImageConfirmInput,
  PropertyModerateInput,
  RevokeAssignmentInput,
  PropertyOwnerStatusInput,
  UpdatePropertyInput,
} from '@bmpl/validation';
import { Prisma } from '@bmpl/database';
import { PrismaService } from '../prisma/prisma.service';
import { StorageService } from '../storage/storage.service';
import { UploadIngestService } from '../storage/upload-ingest.service';
import { AuditService } from '../audit/audit.service';
import { NotificationsService } from '../notifications/notifications.service';
import { PropertyOwnerService } from './property-owner.service';
import { AgentService } from './agent.service';
import { MessagingService } from '../messaging/messaging.service';

export interface Actor {
  userId: string;
  status?: string;
  permissions?: string[];
}

/** Statuses a lister may still edit. What an edit does to the status differs: see update(). */
const EDITABLE: string[] = ['DRAFT', 'REJECTED', 'MORE_INFO_REQUIRED', 'WITHDRAWN', 'PUBLISHED', 'UNDER_OFFER', 'ARCHIVED', 'SUSPENDED'];
/** Publicly visible: an edit takes these back to review. */
const LIVE: string[] = ['PUBLISHED', 'UNDER_OFFER'];
const LISTER_CORRECTION_NOTE = 'Corrected by the lister while suspended.';
/** Statuses eligible for (re)submission to moderation. */
const SUBMITTABLE: string[] = ['DRAFT', 'REJECTED', 'MORE_INFO_REQUIRED', 'WITHDRAWN'];
const n = (v: bigint | null) => (v == null ? null : Number(v));
const round2 = (v: number | null | undefined) => (v == null ? null : Math.round(v * 100) / 100);

/**
 * Property listings (M25). Owner-authored. Moderation gates whether a listing becomes
 * PUBLICLY DISCOVERABLE (submit → admin approve → PUBLISHED) — a lister cannot put an
 * unapproved listing in front of a public search. That gate does NOT extend to every
 * later write on an already-published listing: TEXT edits (update()) send it back to
 * SUBMITTED for a fresh review, and so does ATTACHING a photo (confirmImage) to a live
 * listing, since that is the one image write that can introduce unreviewed content. Reorder,
 * make-primary and delete introduce nothing and leave the status alone (MDF-22). Every write is ownership-scoped — an owner
 * reaches only their own listings, an agent only ones with an ACCEPTED assignment (or
 * listing.agentProfileId) pointing to them; cross access is a 404. Private documents and
 * the exact address are NEVER exposed on public surfaces.
 */
@Injectable()
export class PropertiesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly ingest: UploadIngestService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
    private readonly owners: PropertyOwnerService,
    private readonly agents: AgentService,
    private readonly messaging: MessagingService,
  ) {}

  // ===========================================================================
  // Keys
  // ===========================================================================
  private async uniqueSlug(title: string) {
    const base = slugify(title) || 'property';
    let candidate = base;
    for (let i = 2; i < 500; i += 1) {
      if (!(await this.prisma.propertyListing.findUnique({ where: { slug: candidate } }))) return candidate;
      candidate = slugWithSuffix(base, i);
    }
    return slugWithSuffix(base, Date.now() % 100000);
  }

  private async uniqueReference() {
    for (let i = 0; i < 500; i += 1) {
      const ref = `RE-${randomUUID().replace(/-/g, '').slice(0, 8).toUpperCase()}`;
      if (!(await this.prisma.propertyListing.findUnique({ where: { reference: ref } }))) return ref;
    }
    return `RE-${Date.now().toString(36).toUpperCase()}`;
  }

  // ===========================================================================
  // Authorization
  // ===========================================================================
  /** Load a listing the actor may MANAGE (owner-of OR accepted-agent-of), or 404. */
  async requireManageable(actor: Actor, listingId: string) {
    const listing = await this.prisma.propertyListing.findUnique({
      where: { id: listingId },
      include: { ownerProfile: true, agentProfile: true },
    });
    if (!listing || listing.deletedAt) throw new NotFoundException('Listing not found.');
    if (listing.ownerProfile.userId === actor.userId) return { listing, role: 'OWNER' as const };
    // A suspended / deactivated agent keeps no manage rights over the listings they were assigned.
    if (listing.agentProfile && listing.agentProfile.userId === actor.userId && listing.agentProfile.approvalStatus === 'APPROVED' && listing.agentProfile.isActive) return { listing, role: 'AGENT' as const };
    // An ACCEPTED assignment alone is not access: only the listing's CURRENT agent manages it (a replaced agent loses access).
    throw new NotFoundException('Listing not found.');
  }

  /** Assert the acting lister may take a publishing action (not suspended/inactive). */
  private assertPublishable(ctx: Awaited<ReturnType<PropertiesService['requireManageable']>>) {
    if (ctx.role === 'OWNER') {
      if (ctx.listing.ownerProfile.approvalStatus === 'SUSPENDED') throw new ForbiddenException('Your property-owner account is suspended.');
    } else {
      const a = ctx.listing.agentProfile;
      if (!a || a.approvalStatus === 'SUSPENDED') throw new ForbiddenException('Your agent account is suspended.');
      if (!a.isActive) throw new ForbiddenException('Your agent account is inactive.');
    }
  }

  // ===========================================================================
  // Lifecycle
  // ===========================================================================
  async create(actor: Actor, dto: CreatePropertyInput) {
    const owner = await this.owners.requirePublishableOwner(actor.userId);
    const listing = await this.prisma.propertyListing.create({
      data: {
        ownerProfileId: owner.id,
        purpose: dto.purpose,
        propertyType: dto.propertyType,
        title: dto.title,
        slug: await this.uniqueSlug(dto.title),
        reference: await this.uniqueReference(),
        description: dto.description,
        priceMinor: BigInt(dto.priceMinor),
        rentalPeriod: dto.rentalPeriod ?? null,
        negotiable: dto.negotiable ?? false,
        district: dto.district ?? null,
        locality: dto.locality ?? null,
        generalAddress: dto.generalAddress ?? null,
        exactAddress: dto.exactAddress ?? null,
        latitude: dto.latitude ?? null,
        longitude: dto.longitude ?? null,
        locationVisibility: dto.locationVisibility ?? 'DISTRICT_ONLY',
        bedrooms: dto.bedrooms ?? null,
        bathrooms: dto.bathrooms ?? null,
        halfBathrooms: dto.halfBathrooms ?? null,
        parkingSpaces: dto.parkingSpaces ?? null,
        propertySize: dto.propertySize ?? null,
        landSize: dto.landSize ?? null,
        areaUnit: dto.areaUnit ?? null,
        yearBuilt: dto.yearBuilt ?? null,
        furnishing: dto.furnishing ?? null,
        tenure: dto.tenure ?? null,
        petPolicy: dto.petPolicy ?? null,
        availabilityDate: dto.availabilityDate ?? null,
        leaseTerm: dto.leaseTerm ?? null,
        condition: dto.condition ?? null,
        videoUrl: dto.videoUrl ?? null,
        status: 'DRAFT',
        amenities: dto.amenities?.length ? { create: dedupe(dto.amenities).map((name) => ({ name })) } : undefined,
        utilities: dto.utilities?.length ? { create: dedupe(dto.utilities).map((name) => ({ name })) } : undefined,
        currency: dto.currency,
        priceHistory: { create: { priceMinor: BigInt(dto.priceMinor), currency: dto.currency } },
        statusHistory: { create: { fromStatus: null, toStatus: 'DRAFT', actorId: actor.userId } },
      },
    });
    await this.audit.record({ action: 'PROPERTY_CREATED', actorId: actor.userId, newValue: { listingId: listing.id } });
    return this.managedDetail(actor, listing.id);
  }

  async update(actor: Actor, listingId: string, dto: UpdatePropertyInput) {
    const ctx = await this.requireManageable(actor, listingId);
    if (!EDITABLE.includes(ctx.listing.status)) throw new BadRequestException('This listing cannot be edited in its current status.');
    const from = ctx.listing.status;
    // A live listing goes back to review (never edited in public unseen); an archived one
    // comes back as a draft; a suspended one stays suspended.
    const to = LIVE.includes(from) ? 'SUBMITTED' : from === 'ARCHIVED' ? 'DRAFT' : from;
    if (to !== from) {
      this.assertPublishable(ctx);
      if (to === 'SUBMITTED' && dto.district === null) throw new BadRequestException('Add the property district before submitting.');
    }
    // The same number in another currency is a different price.
    const priceChanged =
      (dto.priceMinor !== undefined && BigInt(dto.priceMinor) !== ctx.listing.priceMinor) || (dto.currency !== undefined && dto.currency !== ctx.listing.currency);
    await this.prisma.$transaction(async (tx) => {
      // Conditional on the status just checked, so an edit racing an admin suspension
      // cannot move the listing out of SUSPENDED.
      const claimed = await tx.propertyListing.updateMany({
        where: { id: listingId, status: from },
        data: { status: to as never, ...(from === 'ARCHIVED' ? { archivedAt: null } : {}) },
      });
      if (!claimed.count) throw new ConflictException('This listing changed while you were editing it. Reload and try again.');
      if (to !== from || from === 'SUSPENDED') {
        await tx.propertyStatusHistory.create({ data: { listingId, fromStatus: from, toStatus: to as never, actorId: actor.userId, note: from === 'SUSPENDED' ? LISTER_CORRECTION_NOTE : 'Edited by the lister.' } });
      }
      await tx.propertyListing.update({
        where: { id: listingId },
        data: {
          purpose: dto.purpose ?? undefined,
          propertyType: dto.propertyType ?? undefined,
          title: dto.title ?? undefined,
          description: dto.description ?? undefined,
          priceMinor: dto.priceMinor === undefined ? undefined : BigInt(dto.priceMinor),
          currency: dto.currency,
          rentalPeriod: dto.rentalPeriod === undefined ? undefined : dto.rentalPeriod,
          negotiable: dto.negotiable ?? undefined,
          district: dto.district === undefined ? undefined : dto.district,
          locality: dto.locality === undefined ? undefined : dto.locality,
          generalAddress: dto.generalAddress === undefined ? undefined : dto.generalAddress,
          exactAddress: dto.exactAddress === undefined ? undefined : dto.exactAddress,
          latitude: dto.latitude === undefined ? undefined : dto.latitude,
          longitude: dto.longitude === undefined ? undefined : dto.longitude,
          locationVisibility: dto.locationVisibility ?? undefined,
          bedrooms: dto.bedrooms === undefined ? undefined : dto.bedrooms,
          bathrooms: dto.bathrooms === undefined ? undefined : dto.bathrooms,
          halfBathrooms: dto.halfBathrooms === undefined ? undefined : dto.halfBathrooms,
          parkingSpaces: dto.parkingSpaces === undefined ? undefined : dto.parkingSpaces,
          propertySize: dto.propertySize === undefined ? undefined : dto.propertySize,
          landSize: dto.landSize === undefined ? undefined : dto.landSize,
          areaUnit: dto.areaUnit === undefined ? undefined : dto.areaUnit,
          yearBuilt: dto.yearBuilt === undefined ? undefined : dto.yearBuilt,
          furnishing: dto.furnishing === undefined ? undefined : dto.furnishing,
          tenure: dto.tenure === undefined ? undefined : dto.tenure,
          petPolicy: dto.petPolicy === undefined ? undefined : dto.petPolicy,
          availabilityDate: dto.availabilityDate === undefined ? undefined : dto.availabilityDate,
          leaseTerm: dto.leaseTerm === undefined ? undefined : dto.leaseTerm,
          condition: dto.condition === undefined ? undefined : dto.condition,
          videoUrl: dto.videoUrl === undefined ? undefined : dto.videoUrl,
        },
      });
      if (dto.amenities) {
        await tx.propertyAmenity.deleteMany({ where: { listingId } });
        const names = dedupe(dto.amenities);
        if (names.length) await tx.propertyAmenity.createMany({ data: names.map((name) => ({ listingId, name })) });
      }
      if (dto.utilities) {
        await tx.propertyUtility.deleteMany({ where: { listingId } });
        const names = dedupe(dto.utilities);
        if (names.length) await tx.propertyUtility.createMany({ data: names.map((name) => ({ listingId, name })) });
      }
      if (priceChanged) await tx.propertyPriceHistory.create({ data: { listingId, priceMinor: dto.priceMinor === undefined ? ctx.listing.priceMinor : BigInt(dto.priceMinor), currency: dto.currency ?? ctx.listing.currency } });
    });
    await this.audit.record({ action: 'PROPERTY_UPDATED', actorId: actor.userId, newValue: { listingId, priceChanged, from, to } });
    if (to === 'SUBMITTED') {
      await this.notifications.notifyAdmins('properties.read', { type: 'MARKETPLACE', event: 'ADMIN_PROPERTY_LISTING_SUBMITTED', title: 'Edited listing awaiting review', body: `"${ctx.listing.title}" was edited while live and needs review.`, data: { listingId } });
    }
    return this.managedDetail(actor, listingId);
  }

  async submit(actor: Actor, listingId: string) {
    const ctx = await this.requireManageable(actor, listingId);
    this.assertPublishable(ctx);
    if (!SUBMITTABLE.includes(ctx.listing.status)) throw new BadRequestException('This listing cannot be submitted from its current status.');
    if (!ctx.listing.district) throw new BadRequestException('Add the property district before submitting.');
    await this.transition(listingId, ctx.listing.status, 'SUBMITTED', actor.userId, null, { moderationReason: null });
    await this.audit.record({ action: 'PROPERTY_SUBMITTED', actorId: actor.userId, newValue: { listingId } });
    await this.notifications.notifyAdmins('properties.read', { type: 'MARKETPLACE', event: 'ADMIN_PROPERTY_LISTING_SUBMITTED', title: 'Listing submitted for review', body: `"${ctx.listing.title}" was submitted for review.`, data: { listingId } });
    return this.managedDetail(actor, listingId);
  }

  async ownerStatus(actor: Actor, listingId: string, dto: PropertyOwnerStatusInput) {
    const ctx = await this.requireManageable(actor, listingId);
    const s = ctx.listing.status;
    let to: string = s;
    const extra: Prisma.PropertyListingUpdateInput = {};
    switch (dto.action) {
      case 'WITHDRAW':
        if (!['PUBLISHED', 'UNDER_OFFER', 'APPROVED', 'SUBMITTED', 'UNDER_REVIEW', 'MORE_INFO_REQUIRED'].includes(s)) throw new BadRequestException('This listing cannot be withdrawn from its current status.');
        to = 'WITHDRAWN';
        break;
      case 'UNDER_OFFER':
        if (s !== 'PUBLISHED') throw new BadRequestException('Only a published listing can be marked under offer.');
        to = 'UNDER_OFFER';
        break;
      case 'SOLD':
        if (!['PUBLISHED', 'UNDER_OFFER'].includes(s)) throw new BadRequestException('Only a live listing can be marked sold.');
        if (ctx.listing.purpose !== 'FOR_SALE') throw new BadRequestException('Only a for-sale listing can be marked sold.');
        to = 'SOLD';
        extra.soldAt = new Date();
        break;
      case 'RENTED':
        if (!['PUBLISHED', 'UNDER_OFFER'].includes(s)) throw new BadRequestException('Only a live listing can be marked rented.');
        if (ctx.listing.purpose !== 'FOR_RENT') throw new BadRequestException('Only a for-rent listing can be marked rented.');
        to = 'RENTED';
        extra.rentedAt = new Date();
        break;
      case 'ARCHIVE':
        // Archived listings can be restored to draft, so archiving a suspended one would shed the suspension.
        if (s === 'SUSPENDED') throw new BadRequestException('A suspended listing cannot be archived. Request a review instead.');
        if (s === 'ARCHIVED') throw new BadRequestException('This listing is already archived.');
        if (['SUBMITTED', 'UNDER_REVIEW', 'PUBLISHED', 'UNDER_OFFER'].includes(s)) throw new BadRequestException('Withdraw or wait for review before archiving.');
        to = 'ARCHIVED';
        extra.archivedAt = new Date();
        break;
      case 'RESTORE_TO_DRAFT':
        if (s !== 'ARCHIVED') throw new BadRequestException('Only an archived listing can be restored to draft.');
        this.assertPublishable(ctx);
        to = 'DRAFT';
        extra.archivedAt = null;
        break;
      case 'REQUEST_REVIEW':
        // Asks an admin to look; the status does not move.
        if (s !== 'SUSPENDED') throw new BadRequestException('Only a suspended listing can be sent for review this way.');
        if (!dto.note) throw new BadRequestException('Say what you corrected or why it should be reviewed.');
        this.assertPublishable(ctx);
        break;
    }
    await this.transition(listingId, s, to, actor.userId, dto.action === 'REQUEST_REVIEW' ? `Review requested: ${dto.note}` : null, extra);
    if (dto.action === 'REQUEST_REVIEW') {
      await this.audit.record({ action: 'PROPERTY_STATUS_CHANGED', actorId: actor.userId, newValue: { listingId, reviewRequested: true } });
      await this.notifications.notifyAdmins('properties.read', { type: 'MARKETPLACE', event: 'ADMIN_PROPERTY_LISTING_SUBMITTED', title: 'Review requested for a suspended listing', body: `"${ctx.listing.title}": ${dto.note}`, data: { listingId } });
      return this.managedDetail(actor, listingId);
    }
    await this.audit.record({ action: 'PROPERTY_STATUS_CHANGED', actorId: actor.userId, newValue: { listingId, from: s, to } });
    await this.notifyListers(listingId, { title: 'Listing status updated', body: `"${ctx.listing.title}" is now ${to.replace(/_/g, ' ').toLowerCase()}.`, data: { listingId, status: to } }, actor.userId);
    return this.managedDetail(actor, listingId);
  }

  /**
   * Soft delete, owner only. The listing leaves every lister and public read; its row,
   * enquiries, viewing requests and history stay for admins. It is parked as ARCHIVED so
   * every public status filter already excludes it.
   */
  async remove(actor: Actor, listingId: string) {
    const ctx = await this.requireManageable(actor, listingId);
    if (ctx.role !== 'OWNER') throw new ForbiddenException('Only the listing owner can delete a listing.');
    const from = ctx.listing.status;
    // Deleting would take a suspended listing out of moderation's reach.
    if (from === 'SUSPENDED') throw new BadRequestException('A suspended listing cannot be deleted. Request a review instead.');
    await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.propertyListing.updateMany({ where: { id: listingId, status: from, deletedAt: null }, data: { status: 'ARCHIVED', deletedAt: new Date() } });
      if (!claimed.count) throw new ConflictException('This listing changed. Reload and try again.');
      await tx.propertyStatusHistory.create({ data: { listingId, fromStatus: from, toStatus: 'ARCHIVED', actorId: actor.userId, note: 'Deleted by the owner.' } });
    });
    await this.audit.record({ action: 'PROPERTY_STATUS_CHANGED', actorId: actor.userId, newValue: { listingId, from, deleted: true } });
    await this.notifyListers(listingId, { title: 'Listing deleted', body: `"${ctx.listing.title}" was deleted by its owner.`, data: { listingId } }, actor.userId);
    return { id: listingId };
  }

  // ===========================================================================
  // Admin moderation
  // ===========================================================================
  async moderate(actor: Actor, listingId: string, dto: PropertyModerateInput) {
    const listing = await this.prisma.propertyListing.findUnique({ where: { id: listingId } });
    if (!listing) throw new NotFoundException('Listing not found.');
    if (listing.deletedAt) throw new BadRequestException('This listing was deleted by its owner.');
    const reviewable = ['SUBMITTED', 'UNDER_REVIEW'];
    let to: string = listing.status;
    const extra: Prisma.PropertyListingUpdateInput = {};
    let title = 'Listing update';
    switch (dto.action) {
      case 'APPROVE':
        if (!reviewable.includes(listing.status)) throw new BadRequestException('Only a submitted listing can be approved.');
        to = 'PUBLISHED';
        title = 'Your listing is live';
        if (!listing.publishedAt) extra.publishedAt = new Date();
        break;
      case 'REJECT':
        if (!reviewable.includes(listing.status)) throw new BadRequestException('Only a submitted listing can be rejected.');
        to = 'REJECTED';
        title = 'Your listing was not approved';
        break;
      case 'REQUEST_INFO':
        if (!reviewable.includes(listing.status)) throw new BadRequestException('Only a submitted listing can be returned for more info.');
        to = 'MORE_INFO_REQUIRED';
        title = 'More information needed';
        break;
      case 'UNPUBLISH':
        if (!['PUBLISHED', 'UNDER_OFFER'].includes(listing.status)) throw new BadRequestException('Only a live listing can be unpublished.');
        to = 'WITHDRAWN';
        title = 'Your listing was unpublished';
        break;
      case 'SUSPEND':
        // Live listings only: suspending a never-approved listing (DRAFT, SUBMITTED, …)
        // or a closed one (SOLD/RENTED/ARCHIVED) would rewrite a record moderation was
        // never meant to touch.
        if (!['PUBLISHED', 'UNDER_OFFER'].includes(listing.status)) throw new BadRequestException('Only a live listing can be suspended.');
        to = 'SUSPENDED';
        title = 'Your listing was suspended';
        break;
      case 'RESTORE':
        if (!['SUSPENDED', 'WITHDRAWN'].includes(listing.status)) throw new BadRequestException('Only a suspended or withdrawn listing can be restored.');
        // Neither source state has had its current content looked at by an admin since
        // it went dark: a withdrawn listing is freely editable by its lister, and a
        // suspended one was taken down for cause — lifting the suspension is not itself
        // evidence the cause was addressed. Either way, RESTORE queues a fresh review
        // rather than publishing unseen.
        to = 'SUBMITTED';
        title = 'Your listing was restored and is awaiting review';
        break;
      case 'ARCHIVE':
        // The same rule the owner path enforces: a live listing comes down via
        // UNPUBLISH/SUSPEND first, and one still in review gets a decision.
        // A suspended one stays suspended: archived listings can be restored to draft.
        if (listing.status === 'SUSPENDED') throw new BadRequestException('A suspended listing cannot be archived.');
        if (listing.status === 'ARCHIVED') throw new BadRequestException('This listing is already archived.');
        if (['SUBMITTED', 'UNDER_REVIEW', 'PUBLISHED', 'UNDER_OFFER'].includes(listing.status)) throw new BadRequestException('Withdraw or wait for review before archiving.');
        to = 'ARCHIVED';
        title = 'Your listing was archived';
        extra.archivedAt = new Date();
        break;
    }
    await this.transition(listingId, listing.status, to, actor.userId, dto.reason ?? null, { ...extra, moderationReason: dto.reason ?? null, moderatedById: actor.userId, moderatedAt: new Date() });
    await this.audit.record({ action: to === 'PUBLISHED' ? 'PROPERTY_PUBLISHED' : 'PROPERTY_MODERATED', actorId: actor.userId, newValue: { listingId, action: dto.action, reason: dto.reason ?? null } });
    await this.notifyListers(listingId, { title, body: dto.reason ? `${title}: ${dto.reason}` : title, data: { listingId, status: to } });
    return this.adminDetail(listingId);
  }

  // ===========================================================================
  // Images (PUBLIC bucket)
  // ===========================================================================
  /** Server-side listing-image upload (browser → API → public storage). */
  async uploadImage(actor: Actor, listingId: string, buffer: Buffer | undefined, fileName?: string) {
    await this.requireManageable(actor, listingId);
    const count = await this.prisma.propertyImage.count({ where: { listingId } });
    if (count >= MAX_PROPERTY_IMAGES) throw new BadRequestException(`At most ${MAX_PROPERTY_IMAGES} images per listing.`);
    return this.ingest.image(buffer, STORAGE_PREFIX.propertyImage(listingId), 'public', {
      fileName,
      fallbackName: 'image',
    });
  }

  /** @deprecated Prefer {@link uploadImage} — the browser PUT is cross-origin and fails as "Load failed". */
  async presignImage(actor: Actor, listingId: string, fileName: string, contentType: string) {
    await this.requireManageable(actor, listingId);
    if (!isAllowedProductImageMime(contentType)) throw new BadRequestException('Use a JPEG, PNG, or WebP image.');
    const count = await this.prisma.propertyImage.count({ where: { listingId } });
    if (count >= MAX_PROPERTY_IMAGES) throw new BadRequestException(`At most ${MAX_PROPERTY_IMAGES} images per listing.`);
    const key = this.storage.buildKey(STORAGE_PREFIX.propertyImage(listingId), fileName);
    return this.storage.presignUpload(key, contentType, 'public');
  }

  async confirmImage(actor: Actor, listingId: string, dto: PropertyImageConfirmInput) {
    const ctx = await this.requireManageable(actor, listingId);
    this.storage.assertKeyInNamespace(dto.storageKey, STORAGE_PREFIX.propertyImage(listingId));
    const meta = await this.storage.headObject(dto.storageKey, 'public');
    if (!meta) throw new BadRequestException('The uploaded image could not be found in storage.');
    if (!isAllowedProductImageMime(meta.contentType)) throw new BadRequestException('Use a JPEG, PNG, or WebP image.');
    // Attaching a photo is the one image write that can put UNREVIEWED content in front of
    // the public, so on a live listing it takes the listing back to review exactly as a
    // text edit does (update()). A "replace" is this plus a delete. Reorder, make-primary
    // and delete introduce nothing and leave the status alone (MDF-22).
    const from = ctx.listing.status;
    // LIVE ONLY, deliberately - do NOT "complete the mirror" with update()'s SUSPENDED/ARCHIVED
    // handling. SUSPENDED is an admin action: moving it to SUBMITTED here would let an owner
    // clear a suspension by uploading a picture. ARCHIVED is not public, so nothing to re-review.
    const backToReview = LIVE.includes(from);
    if (backToReview) this.assertPublishable(ctx);
    // MDF-1827 (round 4): the FOR UPDATE + COUNT cap this replaced serialized
    // every concurrent confirm through one interactive transaction and
    // failed almost instantly under a genuine 20-way burst, not at any
    // timeout — see JobSeekerProfile.resumeCount's migration for the
    // measured CI evidence this mirrors exactly. Claimed here the same
    // lock-free way: one autocommit `UPDATE ... RETURNING`, no transaction,
    // no row lock. `position`/`isPrimary` come only from THIS statement's own
    // returned value, never a later read, for the same reason resumeCount's
    // isPrimary does — a later read could observe another caller's
    // already-committed claim before that caller's own create has run.
    const claimed = await this.prisma.$queryRaw<Array<{ imageCount: number }>>`
      UPDATE property_listings
      SET "imageCount" = "imageCount" + 1
      WHERE id = ${listingId} AND "imageCount" < ${MAX_PROPERTY_IMAGES}
      RETURNING "imageCount"
    `;
    if (claimed.length !== 1) throw new BadRequestException(`At most ${MAX_PROPERTY_IMAGES} images per listing.`);
    const position = claimed[0]!.imageCount - 1;
    const isPrimary = claimed[0]!.imageCount === 1;
    const releaseImageSlot = () =>
      this.prisma.propertyListing.updateMany({ where: { id: listingId, imageCount: { gt: 0 } }, data: { imageCount: { decrement: 1 } } });

    let transitioned = false;
    try {
      if (backToReview) {
        // Unchanged CAS, now standalone rather than inside the removed
        // transaction — it was always self-guarding (a conditional write
        // comparing against the `from` this method read before any lock),
        // never dependent on the FOR UPDATE lock that only ever existed for
        // the image cap above.
        const statusClaimed = await this.prisma.propertyListing.updateMany({ where: { id: listingId, status: from }, data: { status: 'SUBMITTED' } });
        // Thrown here, not released here: the catch block below is the ONE
        // place that releases the image slot, for every failure path alike
        // (this one included) — releasing here too would double-decrement
        // the counter, exactly the "worse than the leak it repairs" bug
        // resumeCount's own compensator was built to avoid.
        if (!statusClaimed.count) throw new ConflictException('This listing changed while you were editing it. Reload and try again.');
        transitioned = true;
        await this.prisma.propertyStatusHistory.create({ data: { listingId, fromStatus: from, toStatus: 'SUBMITTED', actorId: actor.userId, note: 'Photo added by the lister.' } });
      }
      await this.prisma.propertyImage.create({
        data: { listingId, storageKey: dto.storageKey, altText: dto.altText ?? null, caption: dto.caption ?? null, areaLabel: dto.areaLabel ?? null, position, isPrimary },
      });
    } catch (e) {
      // Three independent statements, not one transaction — a failure after
      // the image-slot claim (always) or after the status transition (only
      // when this call made one) must give both back, same reasoning as
      // resumeCount's own compensating decrement: scoped to this call's own
      // prior writes, never a recompute from the real state, which would
      // race a different concurrent caller's own in-flight claim.
      await releaseImageSlot();
      if (transitioned) {
        await this.prisma.propertyListing.updateMany({ where: { id: listingId, status: 'SUBMITTED' }, data: { status: from } });
      }
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') throw new BadRequestException('That image was already added.');
      throw e;
    }
    if (backToReview) {
      await this.audit.record({ action: 'PROPERTY_UPDATED', actorId: actor.userId, newValue: { listingId, photoAdded: true, from, to: 'SUBMITTED' } });
      await this.notifications.notifyAdmins('properties.read', { type: 'MARKETPLACE', event: 'ADMIN_PROPERTY_LISTING_SUBMITTED', title: 'Edited listing awaiting review', body: `"${ctx.listing.title}" had a photo added while live and needs review.`, data: { listingId } });
    }
    return this.managedDetail(actor, listingId);
  }

  async setPrimaryImage(actor: Actor, listingId: string, imageId: string) {
    await this.requireManageable(actor, listingId);
    const img = await this.prisma.propertyImage.findFirst({ where: { id: imageId, listingId } });
    if (!img) throw new NotFoundException('Image not found.');
    await this.prisma.$transaction([
      this.prisma.propertyImage.updateMany({ where: { listingId }, data: { isPrimary: false } }),
      this.prisma.propertyImage.update({ where: { id: imageId }, data: { isPrimary: true } }),
    ]);
    return this.managedDetail(actor, listingId);
  }

  async reorderImages(actor: Actor, listingId: string, orderedIds: string[]) {
    await this.requireManageable(actor, listingId);
    const imgs = await this.prisma.propertyImage.findMany({ where: { listingId }, select: { id: true } });
    const known = new Set(imgs.map((i) => i.id));
    const ordered = orderedIds.filter((id) => known.has(id));
    await this.prisma.$transaction(ordered.map((id, position) => this.prisma.propertyImage.update({ where: { id }, data: { position } })));
    return this.managedDetail(actor, listingId);
  }

  async deleteImage(actor: Actor, listingId: string, imageId: string) {
    await this.requireManageable(actor, listingId);
    const img = await this.prisma.propertyImage.findFirst({ where: { id: imageId, listingId } });
    if (!img) throw new NotFoundException('Image not found.');
    await this.prisma.propertyImage.delete({ where: { id: imageId } });
    // MDF-1827 (round 4): imageCount is the cap's own source of truth now —
    // same symmetry as JobSeekerService.deleteResume's own decrement. The
    // `findFirst` above already confirmed this row existed and belonged to
    // this listing, so the delete above is this call's own real decrement to
    // give back, never a guess.
    await this.prisma.propertyListing.updateMany({ where: { id: listingId, imageCount: { gt: 0 } }, data: { imageCount: { decrement: 1 } } });
    await this.storage.deleteObject(img.storageKey, 'public');
    if (img.isPrimary) {
      const next = await this.prisma.propertyImage.findFirst({ where: { listingId }, orderBy: { position: 'asc' } });
      if (next) await this.prisma.propertyImage.update({ where: { id: next.id }, data: { isPrimary: true } });
    }
    return this.managedDetail(actor, listingId);
  }

  // ===========================================================================
  // Documents (PRIVATE bucket) — owner / assigned-accepted agent / permitted admin
  // ===========================================================================
  /** Server-side listing-document upload (browser → API → private storage). */
  async uploadDocument(actor: Actor, listingId: string, buffer: Buffer | undefined, fileName?: string) {
    await this.requireManageable(actor, listingId);
    return this.ingest.document(buffer, STORAGE_PREFIX.propertyDocument(listingId), 'private', {
      fileName,
      fallbackName: 'document',
    });
  }

  /** @deprecated Prefer {@link uploadDocument} — the browser PUT is cross-origin and fails as "Load failed". */
  async presignDocument(actor: Actor, listingId: string, fileName: string, contentType: string) {
    await this.requireManageable(actor, listingId);
    if (!isAllowedDocumentMime(contentType)) throw new BadRequestException('Upload a PDF or image (JPEG, PNG, WebP, HEIC).');
    const key = this.storage.buildKey(STORAGE_PREFIX.propertyDocument(listingId), fileName);
    return this.storage.presignUpload(key, contentType, 'private');
  }

  async confirmDocument(actor: Actor, listingId: string, dto: PropertyDocumentConfirmInput) {
    await this.requireManageable(actor, listingId);
    this.storage.assertKeyInNamespace(dto.storageKey, STORAGE_PREFIX.propertyDocument(listingId));
    const meta = await this.storage.headObject(dto.storageKey, 'private');
    if (!meta) throw new BadRequestException('The uploaded file could not be found in storage.');
    if (!isAllowedDocumentMime(meta.contentType)) throw new BadRequestException('Upload a PDF or image (JPEG, PNG, WebP, HEIC).');
    if (meta.sizeBytes <= 0 || meta.sizeBytes > MAX_DOCUMENT_BYTES) throw new BadRequestException('The file exceeds the maximum allowed size.');
    try {
      await this.prisma.propertyDocument.create({
        data: { listingId, kind: dto.kind, storageKey: dto.storageKey, label: dto.label ?? null, mimeType: meta.contentType, fileSizeBytes: meta.sizeBytes },
      });
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') throw new BadRequestException('That document was already added.');
      throw e;
    }
    return this.managedDetail(actor, listingId);
  }

  async listDocuments(actor: Actor, listingId: string) {
    await this.requireManageable(actor, listingId);
    const docs = await this.prisma.propertyDocument.findMany({ where: { listingId }, orderBy: { createdAt: 'desc' } });
    return docs.map((d) => this.docMeta(d));
  }

  /** Signed URL for a private listing document — owner / accepted-agent only. */
  async documentUrl(actor: Actor, listingId: string, documentId: string) {
    await this.requireManageable(actor, listingId);
    const doc = await this.prisma.propertyDocument.findFirst({ where: { id: documentId, listingId } });
    if (!doc) throw new NotFoundException('Document not found.');
    return { url: (await this.storage.presignDownload(doc.storageKey, 'private')).url };
  }

  /** Admin document review (gated by property_documents.read at the controller). */
  async adminListDocuments(listingId: string) {
    const listing = await this.prisma.propertyListing.findUnique({ where: { id: listingId }, select: { id: true } });
    if (!listing) throw new NotFoundException('Listing not found.');
    const docs = await this.prisma.propertyDocument.findMany({ where: { listingId }, orderBy: { createdAt: 'desc' } });
    return Promise.all(
      // MDF-1064: PropertyDocuments live in the PRIVATE bucket (see
      // uploadDocument/confirmDocument above and documentUrl's own
      // presignDownload call) — urlOrNull's default visibility is 'public'
      // for the image case at primaryImageUrl, and that default silently
      // carried over here, signing a URL against the wrong bucket. The
      // signature itself is always valid (presignDownload never checks the
      // object exists before signing), so this failed silently as a dead
      // URL on fetch, not as a thrown error an admin could act on.
      docs.map(async (d) => ({ ...this.docMeta(d), url: await this.urlOrNull(d.storageKey, 'private') })),
    );
  }

  // ===========================================================================
  // Agent assignments
  // ===========================================================================
  async assignAgent(actor: Actor, listingId: string, dto: AssignAgentInput) {
    const ctx = await this.requireManageable(actor, listingId);
    if (ctx.role !== 'OWNER') throw new ForbiddenException('Only the listing owner can assign an agent.');
    const agent = await this.prisma.realEstateAgentProfile.findFirst({
      where: dto.agentProfileId ? { id: dto.agentProfileId } : { slug: dto.agentSlug },
    });
    if (!agent || agent.approvalStatus !== 'APPROVED' || !agent.isActive) throw new BadRequestException('That agent is not available for assignment.');
    if (dto.authorizationDocId) {
      const doc = await this.prisma.propertyDocument.findFirst({ where: { id: dto.authorizationDocId, listingId } });
      if (!doc) throw new BadRequestException('The authorization document does not belong to this listing.');
    }
    const assignment = await this.prisma.propertyListingAssignment.create({
      data: {
        listingId,
        ownerProfileId: ctx.listing.ownerProfileId,
        agentProfileId: agent.id,
        agencyId: agent.agencyId ?? null,
        status: 'PENDING',
        authorizationDocId: dto.authorizationDocId ?? null,
      },
    });
    await this.audit.record({ action: 'PROPERTY_ASSIGNMENT_CHANGED', actorId: actor.userId, newValue: { listingId, assignmentId: assignment.id, agentProfileId: agent.id, status: 'PENDING' } });
    await this.notifications.createInApp({ userId: agent.userId, type: 'MARKETPLACE', category: 'PROPERTY', event: 'PROPERTY_ASSIGNMENT_INVITED', title: 'New listing assignment', body: `You were invited to manage "${ctx.listing.title}".`, data: { listingId, assignmentId: assignment.id } });
    return this.managedDetail(actor, listingId);
  }

/**
   * Owner ends an assignment (MDF-1306): a PENDING invite is withdrawn, an ACCEPTED agent is removed and the
   * listing returns to the owner. Mirrors assignAgent's standing: owner-only, and no publishable check, so an
   * owner can always end the relationship, even when the owner or the agent is suspended (the stuck case).
   * Open viewings and enquiries are neither blocked on nor cancelled: they hang off the listing, not the agent,
   * and the owner always has manage access, so they fall to the owner.
 */
  async revokeAssignment(actor: Actor, listingId: string, assignmentId: string, dto: RevokeAssignmentInput) {
    const ctx = await this.requireManageable(actor, listingId);
    if (ctx.role !== 'OWNER') throw new ForbiddenException('Only the listing owner can revoke an agent.');
    const asn = await this.prisma.propertyListingAssignment.findFirst({ where: { id: assignmentId, listingId }, include: { agentProfile: { select: { userId: true } } } });
    if (!asn) throw new NotFoundException('Assignment not found.');
    if (asn.status !== 'PENDING' && asn.status !== 'ACCEPTED') throw new BadRequestException('This assignment has already ended.');
    const clearsListing = asn.status === 'ACCEPTED' && ctx.listing.agentProfileId === asn.agentProfileId;
    await this.prisma.$transaction([
      this.prisma.propertyListingAssignment.update({ where: { id: assignmentId }, data: { status: 'ENDED', endedAt: new Date() } }),
      ...(clearsListing
        ? [this.prisma.propertyListing.update({ where: { id: listingId }, data: { agentProfileId: null, ...(asn.agencyId && ctx.listing.agencyId === asn.agencyId ? { agencyId: null } : {}) } })]
        : []),
    ]);
    await this.audit.record({ action: 'PROPERTY_ASSIGNMENT_CHANGED', actorId: actor.userId, newValue: { listingId, assignmentId, agentProfileId: asn.agentProfileId, status: 'ENDED', by: 'OWNER', reason: dto.reason ?? null } });
    if (asn.agentProfile && clearsListing) {
      await this.stopEnquirySendFor(listingId, [asn.agentProfile.userId]);
      await this.handOverEnquiryThreads(listingId, ctx.listing.ownerProfile.userId, 'This listing is now handled by the owner.');
    }
    if (asn.agentProfile) await this.notifications.createInApp({ userId: asn.agentProfile.userId, type: 'MARKETPLACE', category: 'PROPERTY', event: 'PROPERTY_ASSIGNMENT_ENDED', title: 'Assignment ended', body: `The owner ended your assignment on "${ctx.listing.title}".`, data: { listingId, assignmentId } });
    return this.managedDetail(actor, listingId);
  }

/**
   * An agent who no longer represents a listing keeps READ of the enquiry threads they were already in (their
   * record of the conversation, as a reassigned driver keeps theirs under M17 s4) but can no longer SEND to the
   * enquirer. The participant row is kept (history stays attributed); only canSend is cleared. Scoped to this
   * listing's enquiry threads and to the LISTER role of the given users.
 */
  private async stopEnquirySendFor(listingId: string, userIds: string[]) {
    if (!userIds.length) return;
    const enquiries = await this.prisma.propertyEnquiry.findMany({ where: { listingId }, select: { id: true } });
    if (!enquiries.length) return;
    await this.prisma.conversationParticipant.updateMany({
      where: { userId: { in: userIds }, role: 'LISTER', conversation: { contextType: 'PROPERTY_ENQUIRY', contextId: { in: enquiries.map((e) => e.id) } } },
      data: { canSend: false },
    });
  }

/**
   * The thread handover: when the lister of a listing changes, every not-yet-closed enquiry thread gets the new
   * lister as a participant (so they are notified of the enquirer's next message, which a participant row is
   * what notifyOthers keys on) and one neutral SYSTEM line. Best effort; never throws, and in-app only.
 */
  private async handOverEnquiryThreads(listingId: string, newListerUserId: string, text: string) {
    const threads = await this.prisma.propertyEnquiry.findMany({ where: { listingId, status: { not: 'CLOSED' } }, select: { id: true, enquirerId: true } });
    for (const t of threads) await this.messaging.postPropertyEnquirySystem(t.id, newListerUserId, t.enquirerId, text);
  }

  /** Agent accepts a pending assignment → ACCEPTED + listing.agentProfileId set. */
  async acceptAssignment(actor: Actor, assignmentId: string) {
    const agent = await this.agents.requirePublishableAgent(actor.userId);
    const asn = await this.prisma.propertyListingAssignment.findFirst({
      where: { id: assignmentId, agentProfileId: agent.id },
      include: { listing: { select: { id: true, title: true, ownerProfile: { select: { userId: true } } } } },
    });
    if (!asn) throw new NotFoundException('Assignment not found.');
    if (asn.status !== 'PENDING') throw new BadRequestException('This assignment can no longer be accepted.');
    const replaced = await this.prisma.propertyListingAssignment.findMany({ where: { listingId: asn.listingId, status: 'ACCEPTED', id: { not: assignmentId } }, select: { agentProfile: { select: { userId: true } } } });
    await this.prisma.$transaction([
      // The previous agent's accepted assignment ends when a new agent takes the listing.
      this.prisma.propertyListingAssignment.updateMany({ where: { listingId: asn.listingId, status: 'ACCEPTED', id: { not: assignmentId } }, data: { status: 'ENDED', endedAt: new Date() } }),
      this.prisma.propertyListingAssignment.update({ where: { id: assignmentId }, data: { status: 'ACCEPTED', acceptedAt: new Date() } }),
      // `?? null`, not `?? undefined`: an agent-less new agent must CLEAR the field, not leave
      // the previous agent's agency attribution sitting there (Prisma omits an `undefined` field
      // from the update entirely, which is exactly the bug this line used to have).
      this.prisma.propertyListing.update({ where: { id: asn.listingId }, data: { agentProfileId: agent.id, agencyId: agent.agencyId ?? null } }),
    ]);
    const replacedUsers = replaced.map((r) => r.agentProfile?.userId).filter((u): u is string => !!u && u !== actor.userId);
    await this.stopEnquirySendFor(asn.listingId, replacedUsers);
    if (replaced.length) await this.handOverEnquiryThreads(asn.listingId, actor.userId, 'This listing is now handled by a new agent.');
    await this.audit.record({ action: 'PROPERTY_ASSIGNMENT_CHANGED', actorId: actor.userId, newValue: { listingId: asn.listingId, assignmentId, status: 'ACCEPTED' } });
    await this.notifications.createInApp({ userId: asn.listing.ownerProfile.userId, type: 'MARKETPLACE', category: 'PROPERTY', event: 'PROPERTY_ASSIGNMENT_ACCEPTED', title: 'Agent accepted assignment', body: `An agent accepted managing "${asn.listing.title}".`, data: { listingId: asn.listingId, assignmentId } });
    return this.managedDetail(actor, asn.listingId);
  }

  async declineAssignment(actor: Actor, assignmentId: string) {
    const agent = await this.agents.requireAgentProfile(actor.userId);
    const asn = await this.prisma.propertyListingAssignment.findFirst({ where: { id: assignmentId, agentProfileId: agent.id } });
    if (!asn) throw new NotFoundException('Assignment not found.');
    if (asn.status !== 'PENDING') throw new BadRequestException('This assignment can no longer be declined.');
    await this.prisma.propertyListingAssignment.update({ where: { id: assignmentId }, data: { status: 'DECLINED', endedAt: new Date() } });
    await this.audit.record({ action: 'PROPERTY_ASSIGNMENT_CHANGED', actorId: actor.userId, newValue: { assignmentId, status: 'DECLINED' } });
    return { ok: true };
  }

  async agentAssignments(actor: Actor, status?: string) {
    const agent = await this.agents.requireAgentProfile(actor.userId);
    const rows = await this.prisma.propertyListingAssignment.findMany({
      where: { agentProfileId: agent.id, listing: { deletedAt: null }, ...(status ? { status: status as never } : {}) },
      orderBy: { assignedAt: 'desc' },
      take: 200,
      include: { listing: { select: { id: true, title: true, slug: true, reference: true, status: true } } },
    });
    return rows.map((a) => ({ id: a.id, status: a.status, assignedAt: a.assignedAt, acceptedAt: a.acceptedAt, listing: a.listing }));
  }

  // ===========================================================================
  // Reads (lister-scoped)
  // ===========================================================================
  async ownerList(userId: string, status?: string) {
    const owner = await this.owners.requireOwnerProfile(userId);
    const rows = await this.prisma.propertyListing.findMany({
      where: { ownerProfileId: owner.id, deletedAt: null, ...(status ? { status: status as never } : {}) },
      orderBy: { updatedAt: 'desc' },
      take: 200,
      include: { images: true, _count: { select: { enquiries: true, viewingRequests: true } } },
    });
    return Promise.all(rows.map((l) => this.card(l, { withCounts: true })));
  }

  async agentList(userId: string, status?: string) {
    const agent = await this.agents.requireAgentProfile(userId);
    const rows = await this.prisma.propertyListing.findMany({
      where: { agentProfileId: agent.id, deletedAt: null, ...(status ? { status: status as never } : {}) },
      orderBy: { updatedAt: 'desc' },
      take: 200,
      include: { images: true, _count: { select: { enquiries: true, viewingRequests: true } } },
    });
    return Promise.all(rows.map((l) => this.card(l, { withCounts: true })));
  }

  async managedDetail(actor: Actor, listingId: string) {
    await this.requireManageable(actor, listingId);
    return this.privateDetail(listingId);
  }

  async adminList(filter: { status?: string; district?: string; reported?: boolean }) {
    const where: Prisma.PropertyListingWhereInput = {
      ...(filter.status ? { status: filter.status as never } : {}),
      ...(filter.district ? { district: filter.district as never } : {}),
      ...(filter.reported ? { reports: { some: { status: 'OPEN' } } } : {}),
    };
    const rows = await this.prisma.propertyListing.findMany({
      where,
      orderBy: { updatedAt: 'desc' },
      take: 200,
      include: { images: true, ownerProfile: { select: { legalName: true, displayName: true } }, agentProfile: { select: { displayName: true, slug: true } }, _count: { select: { reports: true, enquiries: true } } },
    });
    return Promise.all(
      rows.map(async (l) => ({
        ...(await this.card(l)),
        status: l.status,
        deletedAt: l.deletedAt,
        moderationReason: l.moderationReason,
        owner: l.ownerProfile.displayName ?? l.ownerProfile.legalName,
        agent: l.agentProfile ? { displayName: l.agentProfile.displayName, slug: l.agentProfile.slug } : null,
        reportCount: l._count.reports,
        enquiryCount: l._count.enquiries,
      })),
    );
  }

  async adminDetail(listingId: string) {
    const listing = await this.prisma.propertyListing.findUnique({ where: { id: listingId }, select: { id: true, deletedAt: true } });
    if (!listing) throw new NotFoundException('Listing not found.');
    return { ...(await this.privateDetail(listingId)), deletedAt: listing.deletedAt };
  }

  // ===========================================================================
  // Serialization
  // ===========================================================================
  /** Location fields respecting the listing's locationVisibility. Exact address is
   *  NEVER included; coordinates are rounded to 2 dp for every tier that emits
   *  them, APPROXIMATE_MAP and EXACT_ADDRESS alike — no tier emits a finer point
   *  than the ~1 km grid (MDF-1795). */
  publicLocation(l: { locationVisibility: LocationVisibility; district: string | null; locality: string | null; generalAddress: string | null; latitude: number | null; longitude: number | null }) {
    const vis = l.locationVisibility;
    const base = { visibility: vis, district: l.district ?? null };
    if (vis === 'DISTRICT_ONLY') return base;
    const withLocality = { ...base, locality: l.locality ?? null };
    if (vis === 'LOCALITY_ONLY') return withLocality;
    if (vis === 'APPROXIMATE_MAP') return { ...withLocality, latitude: round2(l.latitude), longitude: round2(l.longitude) };
    // EXACT_ADDRESS — general address + rounded coords (still never the private exactAddress field)
    return { ...withLocality, generalAddress: l.generalAddress ?? null, latitude: round2(l.latitude), longitude: round2(l.longitude) };
  }

  /** Compact card for public + lister lists. Signs the primary image. */
  async card(
    l: {
      id: string; title: string; slug: string; reference: string; purpose: string; propertyType: string; priceMinor: bigint; currency: string; rentalPeriod: string | null; negotiable: boolean;
      district: string | null; locality: string | null; generalAddress: string | null; latitude: number | null; longitude: number | null; locationVisibility: LocationVisibility;
      bedrooms: number | null; bathrooms: number | null; propertySize: number | null; landSize: number | null; areaUnit: string | null; furnishing: string | null; status: string; publishedAt: Date | null; createdAt: Date; viewCount?: number;
      images?: Array<{ storageKey: string; isPrimary: boolean; position: number }>;
      _count?: { enquiries?: number; viewingRequests?: number };
    },
    opts: { withCounts?: boolean } = {},
  ) {
    return {
      id: l.id,
      title: l.title,
      slug: l.slug,
      reference: l.reference,
      purpose: l.purpose,
      propertyType: l.propertyType,
      priceMinor: n(l.priceMinor),
      currency: l.currency,
      rentalPeriod: l.rentalPeriod,
      negotiable: l.negotiable,
      bedrooms: l.bedrooms,
      bathrooms: l.bathrooms,
      propertySize: l.propertySize,
      landSize: l.landSize,
      areaUnit: l.areaUnit,
      furnishing: l.furnishing,
      status: l.status,
      location: this.publicLocation(l),
      primaryImageUrl: await this.primaryImageUrl(l.images),
      publishedAt: l.publishedAt,
      createdAt: l.createdAt,
      ...(l.viewCount != null ? { viewCount: l.viewCount } : {}),
      ...(opts.withCounts && l._count ? { enquiryCount: l._count.enquiries ?? 0, viewingCount: l._count.viewingRequests ?? 0 } : {}),
    };
  }

  /** Full owner/agent/admin view — includes exact address, private documents list,
   *  status/price history, and assignments. */
  async privateDetail(listingId: string) {
    const l = await this.prisma.propertyListing.findUniqueOrThrow({
      where: { id: listingId },
      include: {
        amenities: { orderBy: { name: 'asc' } },
        utilities: { orderBy: { name: 'asc' } },
        images: { orderBy: { position: 'asc' } },
        documents: { orderBy: { createdAt: 'desc' } },
        statusHistory: { orderBy: { createdAt: 'asc' } },
        priceHistory: { orderBy: { createdAt: 'asc' } },
        assignments: { orderBy: { assignedAt: 'desc' }, include: { agentProfile: { select: { id: true, displayName: true, slug: true } } } },
        _count: { select: { viewingRequests: { where: { status: { in: ['REQUESTED', 'PROPOSED', 'CONFIRMED', 'RESCHEDULED'] } } }, enquiries: { where: { status: 'OPEN' } } } },
        ownerProfile: { select: { id: true, legalName: true, displayName: true, phone: true, email: true } },
        agentProfile: { select: { id: true, displayName: true, slug: true } },
        agency: { select: { id: true, name: true, slug: true } },
      },
    });
    return {
      id: l.id,
      title: l.title,
      slug: l.slug,
      reference: l.reference,
      status: l.status,
      purpose: l.purpose,
      propertyType: l.propertyType,
      description: l.description,
      priceMinor: n(l.priceMinor),
      currency: l.currency,
      rentalPeriod: l.rentalPeriod,
      negotiable: l.negotiable,
      district: l.district,
      locality: l.locality,
      generalAddress: l.generalAddress,
      exactAddress: l.exactAddress,
      latitude: l.latitude,
      longitude: l.longitude,
      locationVisibility: l.locationVisibility,
      bedrooms: l.bedrooms,
      bathrooms: l.bathrooms,
      halfBathrooms: l.halfBathrooms,
      parkingSpaces: l.parkingSpaces,
      propertySize: l.propertySize,
      landSize: l.landSize,
      areaUnit: l.areaUnit,
      yearBuilt: l.yearBuilt,
      furnishing: l.furnishing,
      tenure: l.tenure,
      petPolicy: l.petPolicy,
      availabilityDate: l.availabilityDate,
      leaseTerm: l.leaseTerm,
      condition: l.condition,
      videoUrl: l.videoUrl,
      authorityVerified: l.authorityVerified,
      moderationReason: l.moderationReason,
      viewCount: l.viewCount,
      publishedAt: l.publishedAt,
      soldAt: l.soldAt,
      rentedAt: l.rentedAt,
      createdAt: l.createdAt,
      updatedAt: l.updatedAt,
      amenities: l.amenities.map((a) => a.name),
      utilities: l.utilities.map((u) => u.name),
      images: await Promise.all(l.images.map(async (img) => ({ id: img.id, url: await this.urlOrNull(img.storageKey, 'public'), altText: img.altText, caption: img.caption, areaLabel: img.areaLabel, position: img.position, isPrimary: img.isPrimary }))),
      documents: l.documents.map((d) => this.docMeta(d)),
      statusHistory: l.statusHistory.map((h) => ({ from: h.fromStatus, to: h.toStatus, note: h.note, at: h.createdAt })),
      priceHistory: l.priceHistory.map((p) => ({ priceMinor: n(p.priceMinor), currency: p.currency, at: p.createdAt })),
      assignments: l.assignments.map((a) => ({ id: a.id, status: a.status, agent: a.agentProfile, assignedAt: a.assignedAt, acceptedAt: a.acceptedAt, endedAt: a.endedAt })),
      openViewingCount: l._count.viewingRequests,
      openEnquiryCount: l._count.enquiries,
      owner: { id: l.ownerProfile.id, name: l.ownerProfile.displayName ?? l.ownerProfile.legalName, phone: l.ownerProfile.phone, email: l.ownerProfile.email },
      agent: l.agentProfile,
      agency: l.agency,
    };
  }

  // ===========================================================================
  // helpers
  // ===========================================================================
  private docMeta(d: { id: string; kind: string; label: string | null; mimeType: string; fileSizeBytes: number; scanStatus: string; createdAt: Date }) {
    return { id: d.id, kind: d.kind, label: d.label, mimeType: d.mimeType, fileSizeBytes: d.fileSizeBytes, scanStatus: d.scanStatus, createdAt: d.createdAt };
  }

  private async primaryImageUrl(images?: Array<{ storageKey: string; isPrimary: boolean; position: number }>) {
    if (!images?.length) return null;
    const primary = images.find((i) => i.isPrimary) ?? [...images].sort((a, b) => a.position - b.position)[0];
    return primary ? this.urlOrNull(primary.storageKey, 'public') : null;
  }

  async urlOrNull(key: string | null, visibility: 'public' | 'private') {
    if (!key) return null;
    try {
      return (await this.storage.presignDownload(key, visibility)).url;
    } catch {
      return null;
    }
  }

  private async transition(listingId: string, from: string, to: string, actorId: string, note: string | null, extra: Prisma.PropertyListingUpdateInput = {}) {
    await this.prisma.$transaction(async (tx) => {
      await tx.propertyListing.update({ where: { id: listingId }, data: { status: to as never, ...extra } });
      await tx.propertyStatusHistory.create({ data: { listingId, fromStatus: from as never, toStatus: to as never, actorId, note } });
    });
  }

  private async notifyListers(listingId: string, params: { title: string; body: string; data?: Record<string, unknown> }, exceptUserId?: string) {
    const l = await this.prisma.propertyListing.findUnique({ where: { id: listingId }, include: { ownerProfile: { select: { userId: true } }, agentProfile: { select: { userId: true } } } });
    if (!l) return;
    const recipients = [l.ownerProfile.userId, l.agentProfile?.userId].filter((u) => u && u !== exceptUserId);
    await this.notifications.notifyUsers(recipients, { type: 'MARKETPLACE', category: 'PROPERTY', event: 'PROPERTY_LISTING_STATUS_CHANGED', ...params });
  }
}

const dedupe = (xs: string[]) => [...new Set(xs.map((x) => x.trim()).filter(Boolean))];
