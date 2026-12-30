import { randomUUID } from 'node:crypto';
import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import {
  isAllowedMessageAttachmentMime,
  MAX_MESSAGE_ATTACHMENT_BYTES,
  STORAGE_PREFIX,
  userInitials,
  type ConversationContext,
  type ConversationParticipantRole,
} from '@bmpl/shared';
import type { CreateSupportConversationInput, InternalNoteInput, SendMessageInput } from '@bmpl/validation';
import type { Prisma } from '@bmpl/database';
import { PrismaService } from '../prisma/prisma.service';
import { StorageService } from '../storage/storage.service';
import { UploadIngestService } from '../storage/upload-ingest.service';
import { AuditService } from '../audit/audit.service';
import { NotificationsService } from '../notifications/notifications.service';
import { AVATAR_SELECT, publicAvatarUrl } from '../common/avatar-url';

export interface Actor {
  userId: string;
  permissions?: string[];
  status?: string;
  ipAddress?: string | null;
  sessionId?: string | null;
}

/** The parties resolved from a business context + display labels. */
interface ContextParties {
  customerUserId?: string | null;
  vendorUserId?: string | null;
  currentDriverUserId?: string | null;
  // BMPL-359: a shipment leg's linked recipient — only ever set for
  // SHIPMENT_LEG, since claiming a recipient slot is a shipping-only concept.
  recipientUserId?: string | null;
  // Belize Connect Jobs (M24) — employer↔applicant thread parties.
  employerUserId?: string | null;
  applicantUserId?: string | null;
  // Real Estate (M25) — lister↔enquirer thread parties.
  listerUserId?: string | null;
  enquirerUserId?: string | null;
  listingTitle?: string | null;
  label: string;
  orderNumber?: string | null;
}

const CONV_INCLUDE = {
  participants: {
    include: { user: { select: { firstName: true, lastName: true, ...AVATAR_SELECT } } },
  },
} satisfies Prisma.ConversationInclude;
type ConversationRow = Prisma.ConversationGetPayload<{ include: typeof CONV_INCLUDE }>;

/**
 * Everything a serialized message needs. The sender's picture rides along so a
 * thread shows who is talking — the two parties in an order conversation already
 * know each other's full names, so unlike public reviews these are not shortened.
 */
const MESSAGE_INCLUDE = {
  attachments: true,
  sender: { select: { firstName: true, lastName: true, ...AVATAR_SELECT } },
} satisfies Prisma.MessageInclude;
type MessageRow = Prisma.MessageGetPayload<{ include: typeof MESSAGE_INCLUDE }>;

const MESSAGE_PAGE_SIZE = 500;

/**
 * Opaque pagination cursor for a thread's message list. Keyed on the
 * (createdAt, id) pair of the oldest message already returned, never on
 * createdAt alone — two messages can share a timestamp (same millisecond
 * insert), and a cursor that can't break that tie would skip or repeat a
 * message at the page boundary. `id` (cuid) is unique, so the pair is a
 * strict total order with no ties possible.
 */
function encodeMessageCursor(m: { createdAt: Date; id: string }): string {
  return Buffer.from(`${m.createdAt.toISOString()}|${m.id}`, 'utf8').toString('base64url');
}

function decodeMessageCursor(cursor: string): { createdAt: Date; id: string } {
  const raw = Buffer.from(cursor, 'base64url').toString('utf8');
  const sep = raw.indexOf('|');
  const iso = sep >= 0 ? raw.slice(0, sep) : '';
  const id = sep >= 0 ? raw.slice(sep + 1) : '';
  const createdAt = new Date(iso);
  if (!id || Number.isNaN(createdAt.getTime())) throw new BadRequestException('Invalid cursor.');
  return { createdAt, id };
}

/**
 * Scoped, context-bound conversations (M17). No arbitrary user-to-user chat: every
 * conversation is tied to a vendor-order, a delivery, or a support case, and access
 * is authorized against the caller's live relationship to that context. Driver READ
 * and SEND access are both checked dynamically against the delivery/leg's CURRENT
 * assigned driver (MDF-1328) — a reassigned driver loses both the moment a new
 * driver is current, the same way they already lost send. This is the customer's
 * personal conversation; a driver off the job has no business need to keep reading
 * it, and dispute history remains fully available to staff/admin (`support.read`)
 * regardless. Reverses the "keeps read/history" behaviour this comment used to
 * describe, recorded as an open owner question at MDF-111 and now settled.
 */
@Injectable()
export class MessagingService {
  private readonly logger = new Logger(MessagingService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly ingest: UploadIngestService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
  ) {}

  private isSupport(actor: Actor): boolean {
    return !!actor.permissions?.includes('support.read') || !!actor.permissions?.includes('support.respond');
  }
  private canRespondSupport(actor: Actor): boolean {
    return !!actor.permissions?.includes('support.respond');
  }

  // ===========================================================================
  // Context resolution
  // ===========================================================================
  private async resolveParties(contextType: ConversationContext, contextId: string): Promise<ContextParties> {
    if (contextType === 'VENDOR_ORDER') {
      const vo = await this.prisma.vendorOrder.findUnique({
        where: { id: contextId },
        include: { order: { select: { userId: true, orderNumber: true } }, vendorProfile: { select: { userId: true, businessName: true } } },
      });
      if (!vo) throw new NotFoundException('Order not found.');
      return { customerUserId: vo.order.userId, vendorUserId: vo.vendorProfile.userId, label: `Order ${vo.order.orderNumber} · ${vo.vendorProfile.businessName}`, orderNumber: vo.order.orderNumber };
    }
    if (contextType === 'DELIVERY') {
      const d = await this.prisma.orderDelivery.findUnique({
        where: { id: contextId },
        include: {
          assignedDriver: { select: { userId: true } },
          vendorOrder: { include: { order: { select: { userId: true, orderNumber: true } }, vendorProfile: { select: { userId: true, businessName: true } } } },
        },
      });
      if (!d) throw new NotFoundException('Delivery not found.');
      return {
        customerUserId: d.vendorOrder.order.userId,
        vendorUserId: d.vendorOrder.vendorProfile.userId,
        currentDriverUserId: d.assignedDriver?.userId ?? null,
        label: `Delivery · Order ${d.vendorOrder.order.orderNumber}`,
        orderNumber: d.vendorOrder.order.orderNumber,
      };
    }
    if (contextType === 'SHIPMENT_LEG') {
      const leg = await this.prisma.shipmentLeg.findUnique({
        where: { id: contextId },
        include: {
          assignedDriver: { select: { userId: true } },
          shipment: { select: { customerUserId: true, recipientUserId: true, reference: true } },
        },
      });
      if (!leg) throw new NotFoundException('Job not found.');
      // No vendor: a shipment is between a sender and a recipient, and the
      // customer who booked it is the party the driver may need to reach.
      // BMPL-359: a GENUINELY LINKED recipient (claimed their own account —
      // never sender-typed contact details, see claimAsRecipient) is the
      // other party who may need to reach the SAME driver — but ONLY on a
      // leg that actually ends by delivering to them. recipientUserId is a
      // SHIPMENT-level field, so without this kind check it would read as
      // true for EVERY leg of the shipment, including FIRST_MILE — the
      // courier's coordination with the SENDER's own door, which has nothing
      // to do with the recipient and must stay exactly as invisible to them
      // as the vendor↔driver pickup thread already is to a delivery's
      // customer. A caught-by-its-own-test mistake, not a hypothetical: an
      // earlier version of this check had no kind guard at all, and a
      // multi-leg test proved a recipient could read the completed
      // first-mile thread. LINE_HAUL is excluded for the same reason —
      // hub-to-hub transit has no door to coordinate at either end.
      const recipientFacingLeg = leg.kind === 'LAST_MILE' || leg.kind === 'DIRECT';
      return {
        customerUserId: leg.shipment.customerUserId ?? undefined,
        recipientUserId: recipientFacingLeg ? leg.shipment.recipientUserId ?? undefined : undefined,
        currentDriverUserId: leg.assignedDriver?.userId ?? null,
        label: `Shipment ${leg.shipment.reference} · ${leg.kind === 'FIRST_MILE' ? 'collection' : 'delivery'}`,
      };
    }
    if (contextType === 'JOB_APPLICATION') {
      const app = await this.prisma.jobApplication.findUnique({
        where: { id: contextId },
        include: { job: { include: { employerProfile: { select: { userId: true, companyName: true } } } } },
      });
      if (!app) throw new NotFoundException('Application not found.');
      return { applicantUserId: app.applicantId, employerUserId: app.job.employerProfile.userId, label: `${app.jobTitleSnapshot} · ${app.companySnapshot}` };
    }
    if (contextType === 'PROPERTY_ENQUIRY') {
      const enq = await this.prisma.propertyEnquiry.findUnique({
        where: { id: contextId },
        include: { listing: { include: { ownerProfile: { select: { userId: true } }, agentProfile: { select: { userId: true } } } } },
      });
      if (!enq) throw new NotFoundException('Inquiry not found.');
      // The lister is the assigned agent when present, otherwise the owner.
      const listerUserId = enq.listing.agentProfile?.userId ?? enq.listing.ownerProfile.userId;
      // listingTitle is its own field, not parsed back out of `label`
      // ("Inquiry · {title}") — MDF-1626 needs the bare title for the
      // enquiry-reply notification body, and parsing a display string back
      // into data is the kind of thing that breaks the next time the label
      // format changes for an unrelated reason.
      return { enquirerUserId: enq.enquirerId, listerUserId, label: `Inquiry · ${enq.listing.title}`, listingTitle: enq.listing.title };
    }
    // SUPPORT_CASE / ORDER — parties are recorded as participants directly.
    return { label: 'Support' };
  }

  // ===========================================================================
  // Open / create conversations
  // ===========================================================================

  /** Customer↔Vendor conversation for a vendor-order. */
  async openVendorOrder(actor: Actor, vendorOrderId: string) {
    const parties = await this.resolveParties('VENDOR_ORDER', vendorOrderId);
    if (actor.userId !== parties.customerUserId && actor.userId !== parties.vendorUserId) {
      throw new NotFoundException('Order not found.');
    }
    const conv = await this.ensureConversation('VENDOR_ORDER', vendorOrderId, 'CUSTOMER_VENDOR', actor.userId, parties.label, [
      { userId: parties.customerUserId!, role: 'CUSTOMER' },
      { userId: parties.vendorUserId!, role: 'VENDOR' },
    ]);
    return this.getConversation(actor, conv.id);
  }

  /** Delivery conversation. The pairing is decided by the caller's relationship
   *  (customer→CUSTOMER_DRIVER, vendor→VENDOR_DRIVER); a driver picks via `withParty`. */
  async openDelivery(actor: Actor, deliveryId: string, withParty?: string) {
    const p = await this.resolveParties('DELIVERY', deliveryId);
    if (!p.currentDriverUserId) throw new BadRequestException('No driver is assigned to this delivery yet.');
    let pairing: 'CUSTOMER_DRIVER' | 'VENDOR_DRIVER';
    let members: Array<{ userId: string; role: ConversationParticipantRole }>;
    if (actor.userId === p.customerUserId) {
      pairing = 'CUSTOMER_DRIVER';
      members = [{ userId: p.customerUserId!, role: 'CUSTOMER' }, { userId: p.currentDriverUserId, role: 'DRIVER' }];
    } else if (actor.userId === p.vendorUserId) {
      pairing = 'VENDOR_DRIVER';
      members = [{ userId: p.vendorUserId!, role: 'VENDOR' }, { userId: p.currentDriverUserId, role: 'DRIVER' }];
    } else if (actor.userId === p.currentDriverUserId) {
      pairing = withParty === 'vendor' ? 'VENDOR_DRIVER' : 'CUSTOMER_DRIVER';
      const other = pairing === 'VENDOR_DRIVER' ? { userId: p.vendorUserId!, role: 'VENDOR' as const } : { userId: p.customerUserId!, role: 'CUSTOMER' as const };
      members = [other, { userId: p.currentDriverUserId, role: 'DRIVER' }];
    } else {
      throw new NotFoundException('Delivery not found.');
    }
    const conv = await this.ensureConversation('DELIVERY', deliveryId, pairing, actor.userId, p.label, members);
    return this.getConversation(actor, conv.id);
  }

  /**
   * A linked recipient's own entry point into the per-leg CUSTOMER_DRIVER
   * conversation with whichever driver currently has their parcel (BMPL-359).
   *
   * Reached by shipment REFERENCE, never an internal leg id — a recipient
   * does not know one, the same reason every other recipient-facing route
   * (`ShipmentRecipientController`) uses reference. Scoped by `recipientUserId`,
   * never by reference alone, for the same enumeration-resistance reason
   * `trackAsRecipient` is — a miss reads identically whether the reference
   * does not exist or simply was never claimed by this account.
   *
   * The customer and driver never need this: `ensureShipmentLegThread`
   * already seeds them as initial participants the moment a driver accepts
   * the leg, so they reach it through the ordinary conversation list. A
   * recipient is never an initial member (claiming happens independently,
   * often after acceptance), so without this they would have no discovery
   * path at all even once `authorize()` recognises them — a correct
   * permission check with nothing that leads to it is still a missing
   * feature from where they are standing.
   *
   * "Current leg" starts from the SAME definition `recipientView()` already
   * shows them as their highlighted step (first live, non-completed leg),
   * narrowed to LAST_MILE/DIRECT — the only kinds that end by delivering to
   * the recipient at all. A FIRST_MILE leg can be "current" too (the parcel
   * has not left the sender yet), but that leg is the courier's coordination
   * with the SENDER's own door, never the recipient's — see `resolveParties`'s
   * own comment on why that guard lives there as well, not only here.
   *

   * NEVER CREATES A THREAD ITSELF — only ever joins one that already exists.
   * `assignedDriverProfileId` is set the moment dispatch OFFERS a leg, well
   * before any driver has accepted it (`shipping-messaging.integration.spec.ts`'s
   * own "a thread opens on acceptance, and not before" rule) — an earlier
   * version of this method checked the assigned-driver relation directly,
   * which would have let a recipient's visit create (and thus prematurely
   * enrol) a thread for a leg nobody had accepted yet. Checking for an
   * EXISTING conversation instead means this can only ever join what
   * `ensureShipmentLegThread` already created on real acceptance, never race
   * ahead of it.
   */
  async openShipmentLegForRecipient(actor: Actor, reference: string) {
    const { leg, existing } = await this.recipientCurrentLegConversation(actor, reference);
    if (!leg || !existing) throw new BadRequestException('No courier conversation is open for this shipment yet.');
    const p = await this.resolveParties('SHIPMENT_LEG', leg.id);
    const conv = await this.ensureConversation('SHIPMENT_LEG', leg.id, 'CUSTOMER_DRIVER', actor.userId, p.label, [
      { userId: p.currentDriverUserId!, role: 'DRIVER' },
      { userId: actor.userId, role: 'RECIPIENT' },
    ]);
    return this.getConversation(actor, conv.id);
  }

  /**
   * The conversation id a linked recipient may see, or null if none is open yet.
   * PURE READ: no thread, participant or any other row is created here — a
   * recipient's view must never be able to materialise the capability it reads.
   * Shares its gate with `openShipmentLegForRecipient`, so "null" and "not yours"
   * stay different answers only in that a stranger is refused exactly as the POST
   * refuses them.
   */
  async courierConversationIdForRecipient(actor: Actor, reference: string): Promise<{ conversationId: string | null }> {
    const { existing } = await this.recipientCurrentLegConversation(actor, reference);
    return { conversationId: existing?.id ?? null };
  }

  private async recipientCurrentLegConversation(actor: Actor, reference: string) {
    const s = await this.prisma.shipment.findUnique({
      where: { reference },
      select: { recipientUserId: true, legs: { orderBy: { sequence: 'asc' }, select: { id: true, kind: true, status: true } } },
    });
    if (!s || s.recipientUserId !== actor.userId) throw new NotFoundException('No shipment with that reference.');
    const leg = s.legs.find((l) => (l.kind === 'LAST_MILE' || l.kind === 'DIRECT') && l.status !== 'CANCELLED' && l.status !== 'COMPLETED');
    const existing = leg
      ? await this.prisma.conversation.findUnique({
          where: { contextType_contextId_pairing: { contextType: 'SHIPMENT_LEG', contextId: leg.id, pairing: 'CUSTOMER_DRIVER' } },
        })
      : null;
    return { leg, existing };
  }

  /** Open a support case for the caller, optionally linked to an order/delivery. */
  async openSupport(actor: Actor, dto: CreateSupportConversationInput) {
    if (actor.status && actor.status !== 'ACTIVE') throw new ForbiddenException('Your account cannot start conversations.');
    await this.assertPartyToRelated(actor.userId, dto);
    const contextId = randomUUID(); // each support case is distinct (multiple allowed)
    const conv = await this.ensureConversation('SUPPORT_CASE', contextId, 'USER_SUPPORT', actor.userId, dto.subject, [{ userId: actor.userId, role: 'CUSTOMER' }], dto.subject);
    // The opening message is the case body.
    await this.persistMessage(actor, conv.id, { body: dto.message }, 'USER');
    await this.audit.record({ action: 'CONVERSATION_CREATED', actorId: actor.userId, newValue: { conversationId: conv.id, contextType: 'SUPPORT_CASE', subject: dto.subject, relatedType: dto.relatedType ?? null, relatedId: dto.relatedId ?? null } });
    return this.getConversation(actor, conv.id);
  }

  /**
   * MDF-1852: a case may only name a record the caller is a party to, because
   * staff read the link as true. A record that is not theirs answers exactly
   * like one that does not exist.
   */
  private async assertPartyToRelated(userId: string, dto: CreateSupportConversationInput) {
    const { relatedType, relatedId } = dto;
    if (!relatedType && !relatedId) return;
    if (!relatedType || !relatedId) throw new BadRequestException('Give both what the case is about and which one, or neither.');
    const vendorOrderParty = { OR: [{ order: { userId } }, { vendorProfile: { userId } }] };
    const finders = {
      // A vendor on the order is a party to it too.
      ORDER: () => this.prisma.order.count({ where: { id: relatedId, OR: [{ userId }, { vendorOrders: { some: { vendorProfile: { userId } } } }] } }),
      VENDOR_ORDER: () => this.prisma.vendorOrder.count({ where: { id: relatedId, ...vendorOrderParty } }),
      DELIVERY: () =>
        this.prisma.orderDelivery.count({ where: { id: relatedId, OR: [{ vendorOrder: vendorOrderParty }, { assignedDriver: { userId } }] } }),
      SHIPMENT: () =>
        this.prisma.shipment.count({
          where: { id: relatedId, OR: [{ customerUserId: userId }, { recipientUserId: userId }, { legs: { some: { assignedDriver: { userId } } } }] },
        }),
    } satisfies Record<NonNullable<CreateSupportConversationInput['relatedType']>, () => Promise<number>>;
    if (!(await finders[relatedType]())) throw new NotFoundException('No record with that id.');
  }

  /**
   * Open (or return) the employer↔applicant conversation for a job application
   * (M24). Only the applicant or the employer who owns the job may open it.
   */
  async openJobApplication(actor: Actor, applicationId: string) {
    if (actor.status && actor.status !== 'ACTIVE') throw new ForbiddenException('Your account cannot start conversations.');
    const p = await this.resolveParties('JOB_APPLICATION', applicationId);
    if (actor.userId !== p.applicantUserId && actor.userId !== p.employerUserId) throw new NotFoundException('Application not found.');
    const conv = await this.ensureConversation('JOB_APPLICATION', applicationId, 'EMPLOYER_APPLICANT', actor.userId, p.label, [
      { userId: p.applicantUserId!, role: 'APPLICANT' },
      { userId: p.employerUserId!, role: 'EMPLOYER' },
    ], p.label);
    return this.getConversation(actor, conv.id);
  }

  /**
   * Best-effort SYSTEM message on a job-application thread (M24). Creates/reconciles
   * the employer↔applicant conversation and posts an immutable system line. Called
   * from the applications pipeline after the transaction; never throws to the caller.
   */
  async postJobApplicationSystem(applicationId: string, applicantUserId: string, employerUserId: string, text: string): Promise<void> {
    try {
      const conv = await this.ensureConversation('JOB_APPLICATION', applicationId, 'EMPLOYER_APPLICANT', applicantUserId, text, [
        { userId: applicantUserId, role: 'APPLICANT' },
        { userId: employerUserId, role: 'EMPLOYER' },
      ]);
      await this.prisma.$transaction(async (tx) => {
        await tx.message.create({ data: { conversationId: conv.id, senderId: null, type: 'SYSTEM', body: text } });
        await tx.conversation.update({ where: { id: conv.id }, data: { lastMessageAt: new Date() } });
      });
    } catch {
      // Messaging is a best-effort side-channel — a failure never blocks the pipeline.
    }
  }

  /**
   * Open (or return) the lister↔enquirer conversation for a property enquiry (M25).
   * Only the enquirer or the listing's owner/assigned agent may open it.
   */
  async openPropertyEnquiry(actor: Actor, enquiryId: string) {
    if (actor.status && actor.status !== 'ACTIVE') throw new ForbiddenException('Your account cannot start conversations.');
    const p = await this.resolveParties('PROPERTY_ENQUIRY', enquiryId);
    if (actor.userId !== p.enquirerUserId && actor.userId !== p.listerUserId) throw new NotFoundException('Inquiry not found.');
    const conv = await this.ensureConversation('PROPERTY_ENQUIRY', enquiryId, 'LISTER_ENQUIRER', actor.userId, p.label, [
      { userId: p.enquirerUserId!, role: 'ENQUIRER' },
      { userId: p.listerUserId!, role: 'LISTER' },
    ], p.label);
    return this.getConversation(actor, conv.id);
  }

  /**
   * Best-effort SYSTEM message on a property-enquiry thread (M25). Creates/reconciles
   * the lister↔enquirer conversation and posts an immutable system line. Called from the
   * enquiries pipeline; never throws to the caller.
   */
  async postPropertyEnquirySystem(enquiryId: string, listerUserId: string, enquirerUserId: string, text: string): Promise<void> {
    try {
      const conv = await this.ensureConversation('PROPERTY_ENQUIRY', enquiryId, 'LISTER_ENQUIRER', enquirerUserId, text, [
        { userId: enquirerUserId, role: 'ENQUIRER' },
        { userId: listerUserId, role: 'LISTER' },
      ]);
      await this.prisma.$transaction(async (tx) => {
        await tx.message.create({ data: { conversationId: conv.id, senderId: null, type: 'SYSTEM', body: text } });
        await tx.conversation.update({ where: { id: conv.id }, data: { lastMessageAt: new Date() } });
      });
    } catch {
      // Messaging is a best-effort side-channel — a failure never blocks the pipeline.
    }
  }

  /** Idempotent conversation upsert + participant reconciliation. */
  private async ensureConversation(
    contextType: ConversationContext,
    contextId: string,
    pairing: string,
    createdById: string,
    label: string,
    members: Array<{ userId: string; role: ConversationParticipantRole }>,
    subject?: string,
  ) {
    const existing = await this.prisma.conversation.findUnique({ where: { contextType_contextId_pairing: { contextType, contextId, pairing } } });
    if (existing) {
      // Reconcile participants (e.g. a newly assigned driver joins an existing thread).
      for (const m of members) {
        await this.prisma.conversationParticipant.upsert({
          where: { conversationId_userId: { conversationId: existing.id, userId: m.userId } },
          create: { conversationId: existing.id, userId: m.userId, role: m.role, canSend: true },
          update: { canSend: true, leftAt: null },
        });
      }
      return existing;
    }
    const created = await this.prisma.conversation.create({
      data: {
        contextType,
        contextId,
        pairing,
        subject: subject ?? null,
        createdById,
        participants: { create: members.map((m) => ({ userId: m.userId, role: m.role })) },
        // Seed an immutable system message describing the context.
        messages: { create: { type: 'SYSTEM', body: `Conversation started — ${label}.` } },
        lastMessageAt: new Date(),
      },
    });
    if (contextType !== 'SUPPORT_CASE') {
      await this.audit.record({ action: 'CONVERSATION_CREATED', actorId: createdById, newValue: { conversationId: created.id, contextType, contextId, pairing } });
    }
    return created;
  }

  // ===========================================================================
  // Authorization
  // ===========================================================================

  /** Load a conversation the actor is allowed to READ, or 404. Returns access info. */
  private async authorize(actor: Actor, conversationId: string): Promise<{ conv: ConversationRow; role: ConversationParticipantRole | 'SUPPORT' | null; isSupport: boolean; parties: ContextParties }> {
    const conv = await this.prisma.conversation.findUnique({ where: { id: conversationId }, include: CONV_INCLUDE });
    if (!conv) throw new NotFoundException('Conversation not found.');
    const parties = await this.resolveParties(conv.contextType, conv.contextId);
    const participant = conv.participants.find((p) => p.userId === actor.userId);
    const isSupport = this.isSupport(actor);
    // Relationship-based access (covers a current driver / customer / vendor even
    // before a participant row exists) — but ONLY if that role belongs to THIS
    // conversation's pairing, so a customer related to a delivery still cannot read
    // the vendor↔driver pickup thread. Support can read any conversation.
    const rawRelated =
      actor.userId === parties.currentDriverUserId ? 'DRIVER'
      : actor.userId === parties.customerUserId ? 'CUSTOMER'
      // BMPL-359: checked before VENDOR etc. deliberately has no effect on
      // precedence — recipientUserId is only ever set for SHIPMENT_LEG, which
      // never sets vendorUserId/employerUserId/etc, so these branches cannot
      // collide for the same party. Order here is just readability.
      : actor.userId === parties.recipientUserId ? 'RECIPIENT'
      : actor.userId === parties.vendorUserId ? 'VENDOR'
      : actor.userId === parties.employerUserId ? 'EMPLOYER'
      : actor.userId === parties.applicantUserId ? 'APPLICANT'
      : actor.userId === parties.listerUserId ? 'LISTER'
      : actor.userId === parties.enquirerUserId ? 'ENQUIRER'
      : null;
    const pairingRoles = conv.pairing.split('_'); // e.g. CUSTOMER_DRIVER → [CUSTOMER, DRIVER]
    // RECIPIENT is the one role that deliberately does NOT appear in any
    // pairing's own name — BMPL-359 was ruled to reuse the EXISTING
    // CUSTOMER_DRIVER pairing a shipment leg already has (god: "do not build
    // a new messaging rail and do not invent a new pairing"), not to mint a
    // CUSTOMER_DRIVER_RECIPIENT one. A SHIPMENT_LEG conversation only ever
    // has the one pairing (ensureShipmentLegThread's own comment: "ONE
    // conversation, not two"), so there is no second, wrong-pairing thread
    // for a recipient to leak into the way the pairingRoles check exists to
    // stop a customer reading a VENDOR_DRIVER pickup thread — the check
    // below is this role's ENTIRE scoping, so it is the one place this
    // defect-class is prevented, same as every other role here.
    const relatedRole = rawRelated === 'RECIPIENT' ? 'RECIPIENT' : rawRelated && pairingRoles.includes(rawRelated) ? rawRelated : null;
    if (!participant && !relatedRole && !isSupport) throw new NotFoundException('Conversation not found.');
    const role: ConversationParticipantRole | 'SUPPORT' | null = participant?.role ?? relatedRole ?? (isSupport ? 'SUPPORT' : null);
    return { conv, role, isSupport, parties };
  }

  // A delivery and a shipment courier leg both HAVE a current driver; nothing
  // else does. Keying on the resolved party rather than on the context name is
  // what stops the next new context inheriting a hole this one check closes.
  private isDriverScoped(contextType: ConversationRow['contextType']): boolean {
    return contextType === 'DELIVERY' || contextType === 'SHIPMENT_LEG';
  }

  /**
   * Throw unless the actor may READ this conversation right now.
   *
   * MDF-1328: a driver's own participant row never stops saying DRIVER once
   * they are reassigned off — `authorize()` above still resolves it that way
   * deliberately, because `close`/`reopen`/`assertCanSend` all need `role`
   * resolved in order to apply their OWN, already-correct 403 logic for an
   * ex-driver. This is the one additional gate the plain read needs: for a
   * driver-scoped conversation, a driver who is not the CURRENT driver gets
   * the same "not found" a stranger would, same as a reassigned driver
   * already gets for SEND. Everyone else (customer, vendor, recipient,
   * support, the current driver) is untouched.
   */
  private assertCanRead(actor: Actor, ctx: { conv: ConversationRow; role: ConversationParticipantRole | 'SUPPORT' | null; parties: ContextParties }) {
    if (ctx.role !== 'DRIVER') return;
    if (this.isDriverScoped(ctx.conv.contextType) && actor.userId !== ctx.parties.currentDriverUserId) {
      throw new NotFoundException('Conversation not found.');
    }
  }

  /** Throw unless the actor may SEND right now (open + active relationship + not suspended). */
  private assertCanSend(actor: Actor, ctx: { conv: ConversationRow; role: ConversationParticipantRole | 'SUPPORT' | null; parties: ContextParties }) {
    if (ctx.conv.status === 'CLOSED') throw new ForbiddenException('This conversation is closed.');
    if (actor.status && actor.status !== 'ACTIVE') throw new ForbiddenException('Your account cannot send messages.');
    const { role, parties } = ctx;
    if (role === 'SUPPORT') {
      if (!this.canRespondSupport(actor)) throw new ForbiddenException('You cannot reply here.');
      return;
    }
    // Only the CURRENT driver may send.
    if (role === 'DRIVER' && this.isDriverScoped(ctx.conv.contextType) && actor.userId !== parties.currentDriverUserId) {
      throw new ForbiddenException(
        ctx.conv.contextType === 'SHIPMENT_LEG'
          ? 'You are no longer carrying this shipment.'
          : 'You are no longer assigned to this delivery.',
      );
    }
    if (!role) throw new ForbiddenException('You cannot send messages here.');
    const participant = ctx.conv.participants.find((p) => p.userId === actor.userId);
    if (participant && !participant.canSend) throw new ForbiddenException('You can no longer send messages here.');
  }

  // ===========================================================================
  // Messages
  // ===========================================================================

  async sendMessage(actor: Actor, conversationId: string, dto: SendMessageInput) {
    const ctx = await this.authorize(actor, conversationId);
    this.assertCanSend(actor, ctx);
    // Ensure the sender is a participant (a current driver/customer/vendor may not
    // have a row yet) so read state + isolation work.
    await this.ensureSelfParticipant(actor, ctx);
    await this.persistMessage(actor, conversationId, dto, 'USER');
    await this.notifyOthers(ctx, actor.userId, dto.attachmentKeys?.length ? 'attachment' : 'message');
    return this.getConversation(actor, conversationId);
  }

  /** Support/admin internal note — never visible to end users. */
  async addInternalNote(actor: Actor, conversationId: string, dto: InternalNoteInput) {
    if (!this.canRespondSupport(actor)) throw new ForbiddenException('Support permission required.');
    const ctx = await this.authorize(actor, conversationId);
    await this.ensureSupportParticipant(ctx.conv.id, actor.userId);
    await this.persistMessage(actor, conversationId, { body: dto.body }, 'INTERNAL_NOTE');
    await this.audit.record({ action: 'INTERNAL_NOTE_ADDED', actorId: actor.userId, newValue: { conversationId } });
    return this.getConversation(actor, conversationId);
  }

  private async persistMessage(actor: Actor, conversationId: string, dto: SendMessageInput, type: 'USER' | 'SYSTEM' | 'INTERNAL_NOTE') {
    const attachments = dto.attachmentKeys?.length ? await this.resolveAttachments(actor.userId, dto.attachmentKeys) : [];
    const message = await this.prisma.$transaction(async (tx) => {
      const m = await tx.message.create({
        data: {
          conversationId,
          senderId: type === 'SYSTEM' ? null : actor.userId,
          type,
          body: dto.body,
          attachments: attachments.length ? { create: attachments } : undefined,
        },
      });
      await tx.conversation.update({ where: { id: conversationId }, data: { lastMessageAt: new Date() } });
      // The sender has implicitly read up to their own message.
      await tx.conversationParticipant.updateMany({ where: { conversationId, userId: actor.userId }, data: { lastReadAt: new Date() } });
      return m;
    });
    if (type === 'USER') {
      await this.audit.record({ action: 'MESSAGE_SENT', actorId: actor.userId, newValue: { conversationId, messageId: message.id, attachments: attachments.length } });
      if (attachments.length) await this.audit.record({ action: 'MESSAGE_ATTACHMENT_ADDED', actorId: actor.userId, newValue: { conversationId, messageId: message.id, count: attachments.length } });
    }
    return message;
  }

  private async resolveAttachments(userId: string, keys: string[]) {
    const namespace = STORAGE_PREFIX.messageAttachment(userId);
    const out: Array<{ storageKey: string; mimeType: string; fileSizeBytes: number; fileName: string | null }> = [];
    for (const key of keys) {
      this.storage.assertKeyInNamespace(key, namespace);
      const meta = await this.storage.headObject(key, 'private');
      if (!meta) throw new BadRequestException('An uploaded attachment could not be found in storage.');
      if (!isAllowedMessageAttachmentMime(meta.contentType)) throw new BadRequestException('Unsupported attachment type.');
      if (meta.sizeBytes <= 0 || meta.sizeBytes > MAX_MESSAGE_ATTACHMENT_BYTES) throw new BadRequestException('An attachment exceeds the maximum allowed size.');
      // ATT-2: `uploadAttachment` wrote the uploader's real filename as
      // object metadata at upload time (`UploadIngestService.put`) — this is
      // the only place it is ever recoverable, since the key itself carries
      // only a sanitized, truncated, extension-stripped stem. `null`, not a
      // fallback string, when no name was ever given: inventing one here
      // would be fabricated data the uploader never supplied.
      out.push({ storageKey: key, mimeType: meta.contentType, fileSizeBytes: meta.sizeBytes, fileName: meta.fileName ?? null });
    }
    return out;
  }

  /** Server-side message-attachment upload (browser → API → private storage). */
  async uploadAttachment(userId: string, buffer: Buffer | undefined, fileName?: string) {
    return this.ingest.document(buffer, STORAGE_PREFIX.messageAttachment(userId), 'private', {
      fileName,
      fallbackName: 'attachment',
    });
  }

  /** @deprecated Prefer {@link uploadAttachment} — the browser PUT is cross-origin and fails as "Load failed". */
  async presignAttachment(userId: string, fileName: string, contentType: string) {
    if (!isAllowedMessageAttachmentMime(contentType)) throw new BadRequestException('Use an image or PDF.');
    const key = this.storage.buildKey(STORAGE_PREFIX.messageAttachment(userId), fileName);
    return this.storage.presignUpload(key, contentType, 'private');
  }

  // ===========================================================================
  // Read state
  // ===========================================================================

  async markRead(actor: Actor, conversationId: string) {
    const ctx = await this.authorize(actor, conversationId);
    await this.ensureSelfParticipant(actor, ctx);
    const now = new Date();
    await this.prisma.conversationParticipant.updateMany({ where: { conversationId, userId: actor.userId }, data: { lastReadAt: now } });
    // Best-effort read receipt on the latest visible message.
    const last = await this.prisma.message.findFirst({ where: { conversationId, senderId: { not: actor.userId }, deletedAt: null }, orderBy: { createdAt: 'desc' }, select: { id: true } });
    if (last) {
      await this.prisma.messageReadReceipt.upsert({ where: { messageId_userId: { messageId: last.id, userId: actor.userId } }, create: { messageId: last.id, userId: actor.userId, readAt: now }, update: { readAt: now } });
    }
    return { ok: true };
  }

  async unreadCount(actor: Actor) {
    const parts = await this.prisma.conversationParticipant.findMany({ where: { userId: actor.userId }, select: { conversationId: true, lastReadAt: true } });
    let total = 0;
    for (const p of parts) {
      total += await this.countUnread(p.conversationId, actor.userId, p.lastReadAt, this.isSupport(actor));
    }
    return { count: total };
  }

  private async countUnread(conversationId: string, userId: string, lastReadAt: Date | null, isSupport: boolean) {
    return this.prisma.message.count({
      where: {
        conversationId,
        senderId: { not: userId },
        deletedAt: null,
        ...(isSupport ? {} : { type: { not: 'INTERNAL_NOTE' } }),
        ...(lastReadAt ? { createdAt: { gt: lastReadAt } } : {}),
      },
    });
  }

  // ===========================================================================
  // Reads (list + detail)
  // ===========================================================================

  async listForUser(actor: Actor) {
    const parts = await this.prisma.conversationParticipant.findMany({
      where: { userId: actor.userId },
      include: { conversation: { include: CONV_INCLUDE } },
      orderBy: { conversation: { lastMessageAt: 'desc' } },
      take: 100,
    });
    const isSupport = this.isSupport(actor);
    const rows = await Promise.all(
      parts.map(async (p) => {
        const conv = p.conversation;
        // REQ7: one conversation whose context row no longer resolves (e.g. an
        // orphaned DELIVERY/VENDOR_ORDER/etc id) must degrade only ITS OWN row,
        // never the caller's whole list — resolveParties's NotFoundException is
        // the one failure mode isolated here. Any other error (a real bug, a DB
        // outage) is deliberately NOT caught, so it still fails loudly instead
        // of silently vanishing the next time something actually breaks.
        let parties: ContextParties;
        try {
          parties = await this.resolveParties(conv.contextType, conv.contextId);
        } catch (err) {
          if (!(err instanceof NotFoundException)) throw err;
          this.logger.error(
            `listForUser: conversation ${conv.id} (contextType=${conv.contextType}, contextId=${conv.contextId}) has an unresolvable context — degrading this row instead of failing the whole list: ${err.message}`,
          );
          return {
            id: conv.id,
            contextType: conv.contextType,
            pairing: conv.pairing,
            subject: conv.subject ?? 'Conversation unavailable',
            status: conv.status,
            contextLabel: 'Conversation unavailable',
            lastMessage: null,
            lastMessageAt: conv.lastMessageAt,
            unreadCount: 0,
            degraded: true,
          };
        }
        // MDF-1328: same rule as getConversation/assertCanRead — a driver who
        // is no longer the current one on a driver-scoped conversation has no
        // business need to see it in their list either, preview included.
        if (p.role === 'DRIVER' && this.isDriverScoped(conv.contextType) && actor.userId !== parties.currentDriverUserId) {
          return null;
        }
        const last = await this.prisma.message.findFirst({ where: { conversationId: conv.id, deletedAt: null, ...(isSupport ? {} : { type: { not: 'INTERNAL_NOTE' } }) }, orderBy: { createdAt: 'desc' }, select: { body: true, type: true, createdAt: true } });
        return {
          id: conv.id,
          contextType: conv.contextType,
          pairing: conv.pairing,
          subject: conv.subject ?? parties.label,
          status: conv.status,
          contextLabel: parties.label,
          lastMessage: last ? { preview: last.type === 'SYSTEM' ? last.body : last.body.slice(0, 120), type: last.type, createdAt: last.createdAt } : null,
          lastMessageAt: conv.lastMessageAt,
          unreadCount: await this.countUnread(conv.id, actor.userId, p.lastReadAt, isSupport),
          degraded: false,
        };
      }),
    );
    return rows.filter((r): r is NonNullable<typeof r> => r !== null);
  }

  /**
   * `opts.cursor`, when passed, pages strictly backward from the oldest
   * message of a previous call (go-older paging) — the default, cursor-less
   * call is untouched: same 500-newest window, same shape, `nextCursor`
   * omitted entirely rather than sent as null. INTERNAL_NOTE filtering and
   * the cursor range both live in the same `where`, combined by Prisma's
   * implicit AND, so a non-support viewer pages through their own filtered
   * view — a page is never short because a filtered-out note "used up" a
   * cursor slot the viewer couldn't see anyway.
   */
  async getConversation(actor: Actor, conversationId: string, opts: { cursor?: string; limit?: number } = {}) {
    const ctx = await this.authorize(actor, conversationId);
    this.assertCanRead(actor, ctx);
    const showInternal = ctx.isSupport;
    const limit = Math.min(Math.max(opts.limit ?? MESSAGE_PAGE_SIZE, 1), MESSAGE_PAGE_SIZE);
    const cursor = opts.cursor ? decodeMessageCursor(opts.cursor) : null;
    const page = await this.prisma.message.findMany({
      where: {
        conversationId,
        ...(showInternal ? {} : { type: { not: 'INTERNAL_NOTE' } }),
        ...(cursor
          ? { OR: [{ createdAt: { lt: cursor.createdAt } }, { createdAt: cursor.createdAt, id: { lt: cursor.id } }] }
          : {}),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      include: MESSAGE_INCLUDE,
      take: limit + 1,
    });
    const hasMore = page.length > limit;
    const latest = page.slice(0, limit);
    const oldest = latest[latest.length - 1];
    const messages = latest.reverse();
    const serialized = await Promise.all(messages.map((m) => this.serializeMessage(m, actor.userId)));
    return {
      id: ctx.conv.id,
      contextType: ctx.conv.contextType,
      contextId: ctx.conv.contextId,
      pairing: ctx.conv.pairing,
      subject: ctx.conv.subject ?? ctx.parties.label,
      contextLabel: ctx.parties.label,
      status: ctx.conv.status,
      viewerRole: ctx.role,
      canSend: this.computeCanSend(actor, ctx),
      participants: ctx.conv.participants.map((p) => ({
        userId: p.userId,
        role: p.role,
        name: `${p.user.firstName} ${p.user.lastName}`,
        initials: userInitials(p.user.firstName, p.user.lastName),
        avatarUrl: publicAvatarUrl(p.user),
        canSend: p.canSend,
      })),
      messages: serialized,
      ...(hasMore && oldest ? { nextCursor: encodeMessageCursor(oldest) } : {}),
    };
  }

  /**
   * MDF-1837: the support console's view of a case, plus what it was raised
   * about. That link is recorded only on the case's CONVERSATION_CREATED audit
   * row (one per case: `openSupport` mints a fresh contextId every time).
   * `openSupport` refuses a record the requester is not a party to (MDF-1852);
   * cases opened before that check carry whatever the client sent.
   */
  async supportGet(actor: Actor, conversationId: string, opts: { cursor?: string; limit?: number } = {}) {
    const conversation = await this.getConversation(actor, conversationId, opts);
    const created = await this.prisma.auditLog.findFirst({
      where: { action: 'CONVERSATION_CREATED', newValue: { path: ['conversationId'], equals: conversationId } },
      select: { newValue: true },
    });
    const value = (created?.newValue ?? null) as { relatedType?: string | null; relatedId?: string | null } | null;
    const relatedType = value?.relatedType ?? null;
    const relatedId = value?.relatedId ?? null;
    // Admin shipment screens are keyed on the tracking reference, not the id.
    const shipment =
      relatedType === 'SHIPMENT' && relatedId
        ? await this.prisma.shipment.findUnique({ where: { id: relatedId }, select: { reference: true } })
        : null;
    return { ...conversation, relatedType, relatedId, relatedReference: shipment?.reference ?? null };
  }

  private computeCanSend(actor: Actor, ctx: { conv: ConversationRow; role: ConversationParticipantRole | 'SUPPORT' | null; parties: ContextParties }): boolean {
    try {
      this.assertCanSend(actor, ctx);
      return true;
    } catch {
      return false;
    }
  }

  private async serializeMessage(m: MessageRow, viewerId: string) {
    const attachments = await Promise.all(
      m.attachments.map(async (a) => {
        let url: string | null = null;
        try {
          url = (await this.storage.presignDownload(a.storageKey, 'private')).url;
        } catch {
          url = null;
        }
        return { id: a.id, mimeType: a.mimeType, fileName: a.fileName, fileSizeBytes: a.fileSizeBytes, scanStatus: a.scanStatus, url };
      }),
    );
    return {
      id: m.id,
      type: m.type,
      body: m.deletedAt ? '[message removed]' : m.body,
      deleted: !!m.deletedAt,
      senderId: m.senderId,
      senderName: m.sender ? `${m.sender.firstName} ${m.sender.lastName}` : null,
      senderInitials: m.sender ? userInitials(m.sender.firstName, m.sender.lastName) : null,
      senderAvatarUrl: m.sender ? publicAvatarUrl(m.sender) : null,
      isMine: m.senderId === viewerId,
      attachments,
      createdAt: m.createdAt,
      editedAt: m.editedAt,
    };
  }

  // ===========================================================================
  // Close / reopen + support join
  // ===========================================================================

  /**
   * Who may close or reopen a thread. The live counterpart of the driver role is
   * the CURRENT driver on the thread, not whoever created it.
   *
   * SHIPMENT_LEG: only the current driver. A replaced driver must not silence the
   * recipient and the courier who now holds the parcel.
   *
   * DELIVERY: the current driver may, and the creator may too, EXCEPT a driver who
   * created the thread and has since been replaced. A customer or vendor who opened
   * their own thread keeps the right, because they never held the DRIVER role on it.
   *
   * Everything else keeps the creator rule unchanged.
   */
  private canCloseOrReopen(actor: Actor, ctx: { conv: ConversationRow; parties: ContextParties }): boolean {
    if (this.canRespondSupport(actor)) return true;
    if (ctx.conv.contextType === 'SHIPMENT_LEG') return actor.userId === ctx.parties.currentDriverUserId;
    if (ctx.conv.contextType === 'DELIVERY') {
      if (actor.userId === ctx.parties.currentDriverUserId) return true;
      const heldDriverRole = ctx.conv.participants.some((p) => p.userId === actor.userId && p.role === 'DRIVER');
      return ctx.conv.createdById === actor.userId && !heldDriverRole;
    }
    return ctx.conv.createdById === actor.userId;
  }

  async close(actor: Actor, conversationId: string) {
    const ctx = await this.authorize(actor, conversationId);
    if (!this.canCloseOrReopen(actor, ctx)) throw new ForbiddenException('You cannot close this conversation.');
    await this.prisma.conversation.update({ where: { id: conversationId }, data: { status: 'CLOSED', closedAt: new Date(), closedById: actor.userId } });
    await this.persistMessage(actor, conversationId, { body: 'Conversation closed.' }, 'SYSTEM');
    await this.audit.record({ action: 'CONVERSATION_CLOSED', actorId: actor.userId, newValue: { conversationId } });
    // Same audience sendMessage() already tells about a new message (BMPL-231)
    // — this was the one moment in the module that audited an action but told
    // nobody: whoever didn't close it got nothing pushed.
    const others = ctx.conv.participants.filter((p) => p.userId !== actor.userId).map((p) => p.userId);
    await this.notifications.notifyUsers(others, {
      type: 'MARKETPLACE',
      category: 'MESSAGE',
      event: 'CONVERSATION_CLOSED',
      title: 'Conversation closed',
      body: 'A conversation you were part of has been closed.',
      data: { conversationId },
    });
    return this.getConversation(actor, conversationId);
  }

  async reopen(actor: Actor, conversationId: string) {
    const ctx = await this.authorize(actor, conversationId);
    if (!this.canCloseOrReopen(actor, ctx)) throw new ForbiddenException('You cannot reopen this conversation.');
    await this.prisma.conversation.update({ where: { id: conversationId }, data: { status: 'OPEN', closedAt: null, closedById: null } });
    await this.persistMessage(actor, conversationId, { body: 'Conversation reopened.' }, 'SYSTEM');
    await this.audit.record({ action: 'CONVERSATION_REOPENED', actorId: actor.userId, newValue: { conversationId } });
    return this.getConversation(actor, conversationId);
  }

  /** Support agent joins a support thread (requires support.respond). */
  async supportJoin(actor: Actor, conversationId: string) {
    if (!this.canRespondSupport(actor)) throw new ForbiddenException('Support permission required.');
    const conv = await this.prisma.conversation.findUnique({ where: { id: conversationId } });
    if (!conv) throw new NotFoundException('Conversation not found.');
    await this.ensureSupportParticipant(conversationId, actor.userId);
    await this.persistMessage(actor, conversationId, { body: 'Support joined the conversation.' }, 'SYSTEM');
    await this.audit.record({ action: 'SUPPORT_JOINED', actorId: actor.userId, newValue: { conversationId } });
    // Notify the case owner that support responded.
    if (conv.createdById && conv.createdById !== actor.userId) {
      await this.notifications.createInApp({ userId: conv.createdById, type: 'ACCOUNT', category: 'MESSAGE', event: 'SUPPORT_RESPONSE', title: 'Support joined', body: 'A support agent joined your conversation.', data: { conversationId } });
    }
    return this.getConversation(actor, conversationId);
  }

  // ===========================================================================
  // Admin / support lists
  // ===========================================================================

  async supportList(actor: Actor, filter: { status?: string } = {}) {
    if (!this.isSupport(actor)) throw new ForbiddenException('Support permission required.');
    const rows = await this.prisma.conversation.findMany({
      where: { contextType: 'SUPPORT_CASE', ...(filter.status === 'OPEN' || filter.status === 'CLOSED' ? { status: filter.status } : {}) },
      orderBy: { lastMessageAt: 'desc' },
      take: 200,
      include: { createdBy: { select: { firstName: true, lastName: true, email: true } }, _count: { select: { messages: true } } },
    });
    return rows.map((c) => ({ id: c.id, subject: c.subject, status: c.status, requester: c.createdBy ? { name: `${c.createdBy.firstName} ${c.createdBy.lastName}`, email: c.createdBy.email } : null, messageCount: c._count.messages, lastMessageAt: c.lastMessageAt, createdAt: c.createdAt }));
  }

  // ===========================================================================
  // helpers
  // ===========================================================================

  /** Add the acting user as a participant if they reached the conversation via a
   *  live relationship (current driver / customer / vendor / support) without a row
   *  yet. Never re-enables a disabled (reassigned) participant. */
  private async ensureSelfParticipant(actor: Actor, ctx: { conv: ConversationRow; role: ConversationParticipantRole | 'SUPPORT' | null }) {
    if (!ctx.role) return;
    const role: ConversationParticipantRole = ctx.role === 'SUPPORT' ? 'SUPPORT' : ctx.role;
    await this.prisma.conversationParticipant.upsert({
      where: { conversationId_userId: { conversationId: ctx.conv.id, userId: actor.userId } },
      create: { conversationId: ctx.conv.id, userId: actor.userId, role, canSend: true },
      update: {}, // preserve existing canSend/leftAt (e.g. reassignment state)
    });
  }

  private async ensureSupportParticipant(conversationId: string, userId: string) {
    await this.prisma.conversationParticipant.upsert({
      where: { conversationId_userId: { conversationId, userId } },
      create: { conversationId, userId, role: 'SUPPORT', canSend: true },
      update: { role: 'SUPPORT', canSend: true, leftAt: null },
    });
  }

  /**
   * MDF-1626: a PROPERTY_ENQUIRY message gets the enquiry-specific shape here,
   * the ONE place every message in such a thread passes through — whether sent
   * via the dedicated `PropertyEnquiriesService.replyEnquiry` or directly
   * through this generic conversation API (e.g. the shared Messages dashboard,
   * which treats every conversation the same way). Before this, only the
   * dedicated path's own second, explicit notification carried `enquiryId`; a
   * reply sent the other way carried only `conversationId` and read as a
   * plain "New message" — on mobile, `mobileTarget` has no mapping for the
   * generic messages link at all, so that notification was not even tappable,
   * and `unreadForInquiry` (apps/mobile/lib/notifications.ts), which matches
   * on `data.enquiryId`, never saw it either.
   *
   * Deliberately NOT `{ conversationId, enquiryId }` together:
   * `notificationHref` (packages/shared/src/notification-links.ts:76) checks
   * `conversationId` FIRST, unconditionally, ahead of the audience-specific
   * `enquiryId` branches — adding `conversationId` here would silently
   * redirect every property-enquiry reply notification, including the ones
   * already correct today, to the generic `/dashboard/messages` inbox instead
   * of the enquiry page `notification-links.test.ts` already pins this shape
   * against (`"the property-reply notification that used to double-fire"`).
   * `category: 'PROPERTY'`, not the generic `'MESSAGE'`, for the same
   * cross-consumer reason: the property-seeker mobile screen's own unread
   * fetch filters on `category: 'PROPERTY'` before it ever looks at `data`.
   */
  private async notifyOthers(ctx: { conv: ConversationRow; parties: ContextParties }, senderId: string, kind: 'message' | 'attachment') {
    const recipients = ctx.conv.participants.filter((p) => p.userId !== senderId).map((p) => p.userId);
    const isEnquiryReply = ctx.conv.contextType === 'PROPERTY_ENQUIRY';
    await this.notifications.notifyUsers(recipients, {
      type: 'MARKETPLACE',
      category: isEnquiryReply ? 'PROPERTY' : 'MESSAGE',
      event: kind === 'attachment' ? 'MESSAGE_ATTACHMENT' : 'MESSAGE_RECEIVED',
      title: isEnquiryReply ? 'Reply to your enquiry' : 'New message',
      body: isEnquiryReply
        ? kind === 'attachment'
          ? `You received a reply with an attachment about "${ctx.parties.listingTitle}".`
          : `You received a reply about "${ctx.parties.listingTitle}".`
        : kind === 'attachment'
          ? 'You received a new message with an attachment.'
          : 'You received a new message.',
      data: isEnquiryReply ? { enquiryId: ctx.conv.contextId } : { conversationId: ctx.conv.id },
    });
  }

  // ===========================================================================
  // Dispatch hook (best-effort; never throws) — SYSTEM messages + driver swap.
  // ===========================================================================
  /**
   * Open the customer↔driver and vendor↔driver threads for a delivery, so both
   * exist the moment a driver is assigned (M26.3 · Part 11).
   *
   * Previously a conversation only came into being when somebody navigated to it
   * and called openDelivery — which meant `onDeliveryEvent` had nothing to post
   * into, and a customer wanting to tell their driver "gate code is 4821" had to
   * discover the thread first. Assignment is the moment both parties become able
   * to need each other, so it is the moment the threads should exist.
   *
   * Reuses ensureConversation, which is already idempotent and already reconciles
   * participants when a driver is replaced — so a reassignment moves send rights
   * to the new driver without creating a second thread.
   *
   * Best-effort by design: messaging must never fail an assignment. A delivery
   * with no chat thread is a degraded experience; a delivery that failed to
   * assign because chat was unavailable is a broken one.
   */
  async ensureDeliveryThreads(deliveryId: string, driverUserId: string): Promise<void> {
    try {
      const parties = await this.resolveParties('DELIVERY', deliveryId);
      if (parties.customerUserId) {
        await this.ensureConversation('DELIVERY', deliveryId, 'CUSTOMER_DRIVER', driverUserId, parties.label, [
          { userId: parties.customerUserId, role: 'CUSTOMER' },
          { userId: driverUserId, role: 'DRIVER' },
        ]);
      }
      if (parties.vendorUserId) {
        await this.ensureConversation('DELIVERY', deliveryId, 'VENDOR_DRIVER', driverUserId, parties.label, [
          { userId: parties.vendorUserId, role: 'VENDOR' },
          { userId: driverUserId, role: 'DRIVER' },
        ]);
      }
    } catch (err) {
      this.logger.warn(`could not open delivery threads for ${deliveryId}: ${String(err)}`);
    }
  }

  /**
   * Open the one thread a courier leg needs, on acceptance.
   *
   * Deliberately ONE conversation, not two: there is no vendor in a shipment,
   * and the leg's own scope already decides which end of the journey this driver
   * is allowed to talk to. Best-effort, exactly as the delivery version is — a
   * leg with no chat thread is degraded, a leg that failed to accept because
   * chat was unavailable is broken.
   */
  async ensureShipmentLegThread(legId: string, driverUserId: string): Promise<void> {
    try {
      const parties = await this.resolveParties('SHIPMENT_LEG', legId);
      if (!parties.customerUserId) return;
      await this.ensureConversation('SHIPMENT_LEG', legId, 'CUSTOMER_DRIVER', driverUserId, parties.label, [
        { userId: parties.customerUserId, role: 'CUSTOMER' },
        { userId: driverUserId, role: 'DRIVER' },
      ]);
    } catch (err) {
      this.logger.warn(`could not open shipment leg thread for ${legId}: ${String(err)}`);
    }
  }

  async onDeliveryEvent(deliveryId: string, text: string, newDriverUserId?: string | null): Promise<void> {
    try {
      const convs = await this.prisma.conversation.findMany({ where: { contextType: 'DELIVERY', contextId: deliveryId }, select: { id: true } });
      for (const c of convs) {
        await this.prisma.message.create({ data: { conversationId: c.id, type: 'SYSTEM', body: text } });
        await this.prisma.conversation.update({ where: { id: c.id }, data: { lastMessageAt: new Date() } });
        // Disable send for any DRIVER participant who is no longer the current driver.
        if (newDriverUserId !== undefined) {
          await this.prisma.conversationParticipant.updateMany({
            where: { conversationId: c.id, role: 'DRIVER', ...(newDriverUserId ? { userId: { not: newDriverUserId } } : {}) },
            data: { canSend: false, leftAt: new Date() },
          });
        }
      }
    } catch {
      // messaging is non-critical to the delivery transaction
    }
  }
}
