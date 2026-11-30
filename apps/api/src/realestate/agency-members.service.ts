import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@bmpl/database';
import type { InviteAgencyAgentInput } from '@bmpl/validation';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { NotificationsService } from '../notifications/notifications.service';
import { AgencyService } from './agency.service';
import { AgentService } from './agent.service';

type LinkKind = 'AGENCY_AGENT_INVITE' | 'AGENCY_AGENT_JOINED' | 'AGENCY_AGENT_DECLINED' | 'AGENCY_AGENT_LEFT' | 'LISTING_AGENCY_ASSIGNED' | 'LISTING_AGENCY_UNASSIGNED';

/**
 * The agent <-> agency link (RE-AGENCY-LINK). Nothing used to write RealEstateAgentProfile.agencyId,
 * so an agency could never have agents or listings.
 *
 * - The agency MANAGER (agency APPROVED) invites an APPROVED, active agent; the AGENT accepts. Neither
 *   side can force the link: an invite is only usable by the agent it names, only while PENDING, and
 *   only while the agency is still APPROVED.
 * - An agent belongs to at most one agency. The link is written with a conditional update
 *   (`agencyId IS NULL`) so two concurrent accepts cannot double-link.
 * - On accept, the agent's listings that carry no agency become the agency's; on leave/removal the
 *   listings that carry THIS agency revert to the agent alone (agentProfileId and status untouched).
 * - One invite row per (agency, agent): repeats are idempotent, a later re-invite reuses the row.
 * Notifications reuse the existing notification service (no new event codes; clients route on data.kind).
 */
@Injectable()
export class AgencyMembersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
    private readonly agencies: AgencyService,
    private readonly agents: AgentService,
  ) {}

  private async approvedAgency(managerUserId: string) {
    const agency = await this.agencies.requireAgency(managerUserId);
    if (agency.approvalStatus !== 'APPROVED') throw new ForbiddenException('Your agency must be approved before it can invite agents.');
    return agency;
  }

  private notify(userId: string, kind: LinkKind, title: string, body: string, data: Record<string, unknown>) {
    return this.notifications.createInApp({ userId, type: 'MARKETPLACE', category: 'PROPERTY', title, body, data: { kind, ...data } });
  }

  private record(actorId: string, newValue: Record<string, unknown>, tx?: Prisma.TransactionClient) {
    return this.audit.record({ action: 'AGENCY_AGENT_LINK_CHANGED', actorId, newValue }, tx);
  }

  // ---- manager side ----
  async list(managerUserId: string) {
    const agency = await this.agencies.requireAgency(managerUserId);
    const [members, invites] = await Promise.all([
      this.prisma.realEstateAgentProfile.findMany({
        where: { agencyId: agency.id },
        orderBy: { displayName: 'asc' },
        select: { id: true, slug: true, displayName: true, photoKey: true, approvalStatus: true, isActive: true },
      }),
      this.prisma.agencyAgentInvite.findMany({
        where: { agencyId: agency.id, status: 'PENDING' },
        orderBy: { createdAt: 'desc' },
        select: { id: true, status: true, createdAt: true, agentProfile: { select: { id: true, slug: true, displayName: true } } },
      }),
    ]);
    return { members, invites: invites.map((i) => ({ id: i.id, status: i.status, createdAt: i.createdAt, agent: i.agentProfile })) };
  }

  async invite(managerUserId: string, dto: InviteAgencyAgentInput) {
    const agency = await this.approvedAgency(managerUserId);
    const agent = await this.prisma.realEstateAgentProfile.findFirst({
      where: dto.agentProfileId ? { id: dto.agentProfileId } : { slug: dto.agentSlug },
    });
    if (!agent || agent.approvalStatus !== 'APPROVED' || !agent.isActive) throw new BadRequestException('That agent is not available to invite.');
    if (agent.userId === managerUserId) throw new ConflictException('You are the agency manager.');
    if (agent.agencyId === agency.id) return { alreadyMember: true as const };
    if (agent.agencyId) throw new ConflictException('This agent already belongs to another agency.');

    const where = { agencyId_agentProfileId: { agencyId: agency.id, agentProfileId: agent.id } };
    const existing = await this.prisma.agencyAgentInvite.findUnique({ where });
    if (existing?.status === 'PENDING') return this.inviteView(existing.id);
    let row: { id: string };
    try {
      row = existing
        ? await this.prisma.agencyAgentInvite.update({ where, data: { status: 'PENDING', invitedByUserId: managerUserId, respondedAt: null } })
        : await this.prisma.agencyAgentInvite.create({ data: { agencyId: agency.id, agentProfileId: agent.id, invitedByUserId: managerUserId } });
    } catch (e) {
      if ((e as { code?: string }).code !== 'P2002') throw e;
      return this.inviteView((await this.prisma.agencyAgentInvite.findUniqueOrThrow({ where })).id); // lost a create race: same invite
    }
    await this.record(managerUserId, { agencyId: agency.id, agentProfileId: agent.id, inviteId: row.id, status: 'PENDING' });
    await this.notify(agent.userId, 'AGENCY_AGENT_INVITE', 'Agency invitation', `${agency.name} invited you to join their agency.`, { agencyId: agency.id, inviteId: row.id, agentProfileId: agent.id });
    return this.inviteView(row.id);
  }

  private async inviteView(id: string) {
    const i = await this.prisma.agencyAgentInvite.findUniqueOrThrow({
      where: { id },
      select: { id: true, status: true, createdAt: true, agentProfile: { select: { id: true, slug: true, displayName: true } } },
    });
    return { id: i.id, status: i.status, createdAt: i.createdAt, agent: i.agentProfile };
  }

  async cancelInvite(managerUserId: string, inviteId: string) {
    const agency = await this.agencies.requireAgency(managerUserId);
    const inv = await this.prisma.agencyAgentInvite.findFirst({ where: { id: inviteId, agencyId: agency.id } });
    if (!inv) throw new NotFoundException('Invitation not found.');
    const { count } = await this.prisma.agencyAgentInvite.updateMany({ where: { id: inviteId, status: 'PENDING' }, data: { status: 'CANCELLED', respondedAt: new Date() } });
    if (count > 0) await this.record(managerUserId, { agencyId: agency.id, agentProfileId: inv.agentProfileId, inviteId, status: 'CANCELLED' });
    return { cancelled: count > 0 };
  }

  // ---- agent side ----
  async myInvites(agentUserId: string) {
    const agent = await this.agents.requireAgentProfile(agentUserId);
    const rows = await this.prisma.agencyAgentInvite.findMany({
      where: { agentProfileId: agent.id, status: 'PENDING', agency: { approvalStatus: 'APPROVED' } },
      orderBy: { createdAt: 'desc' },
      select: { id: true, status: true, createdAt: true, agency: { select: { id: true, slug: true, name: true, logoKey: true } } },
    });
    return rows;
  }

  async accept(agentUserId: string, inviteId: string) {
    const agent = await this.agents.requirePublishableAgent(agentUserId);
    const inv = await this.prisma.agencyAgentInvite.findFirst({ where: { id: inviteId, agentProfileId: agent.id }, include: { agency: true } });
    if (!inv) throw new NotFoundException('Invitation not found.');
    if (inv.status === 'ACCEPTED' && agent.agencyId === inv.agencyId) return { agencyId: inv.agencyId, joined: true as const }; // idempotent
    if (inv.status !== 'PENDING') throw new ConflictException('This invitation can no longer be accepted.');
    if (inv.agency.approvalStatus !== 'APPROVED') throw new ConflictException('This agency is not currently approved.');

    const listingsLinked = await this.prisma.$transaction(async (tx) => {
      // Conditional link: only an agent with no agency can join one (concurrent accepts cannot double-link).
      const linked = await tx.realEstateAgentProfile.updateMany({ where: { id: agent.id, agencyId: null }, data: { agencyId: inv.agencyId } });
      if (linked.count === 0) throw new ConflictException('You already belong to an agency. Leave it before joining another.');
      const flipped = await tx.agencyAgentInvite.updateMany({ where: { id: inviteId, status: 'PENDING' }, data: { status: 'ACCEPTED', respondedAt: new Date() } });
      if (flipped.count === 0) throw new ConflictException('This invitation can no longer be accepted.');
      const l = await tx.propertyListing.updateMany({ where: { agentProfileId: agent.id, agencyId: null }, data: { agencyId: inv.agencyId } });
      await this.record(agentUserId, { agencyId: inv.agencyId, agentProfileId: agent.id, inviteId, status: 'ACCEPTED', listingsLinked: l.count }, tx);
      return l.count;
    });
    await this.notify(inv.agency.managerUserId, 'AGENCY_AGENT_JOINED', 'Agent joined your agency', `${agent.displayName} accepted your invitation.`, { agencyId: inv.agencyId, inviteId, agentProfileId: agent.id, listingsLinked });
    return { agencyId: inv.agencyId, joined: true as const };
  }

  async decline(agentUserId: string, inviteId: string) {
    const agent = await this.agents.requireAgentProfile(agentUserId);
    const inv = await this.prisma.agencyAgentInvite.findFirst({ where: { id: inviteId, agentProfileId: agent.id }, include: { agency: true } });
    if (!inv) throw new NotFoundException('Invitation not found.');
    const { count } = await this.prisma.agencyAgentInvite.updateMany({ where: { id: inviteId, status: 'PENDING' }, data: { status: 'DECLINED', respondedAt: new Date() } });
    if (count > 0) {
      await this.record(agentUserId, { agencyId: inv.agencyId, agentProfileId: agent.id, inviteId, status: 'DECLINED' });
      await this.notify(inv.agency.managerUserId, 'AGENCY_AGENT_DECLINED', 'Invitation declined', `${agent.displayName} declined your invitation.`, { agencyId: inv.agencyId, inviteId, agentProfileId: agent.id });
    }
    return { status: 'DECLINED' as const };
  }

  // ---- either side ends the link ----
  /** The agency's manager removes a member, or the agent leaves. Anyone else gets 404 (no probing). */
  async removeMember(callerUserId: string, agentProfileId: string) {
    const agent = await this.prisma.realEstateAgentProfile.findUnique({ where: { id: agentProfileId } });
    if (!agent) throw new NotFoundException('Agent not found.');
    const [callerAgency, callerAgent] = await Promise.all([
      this.prisma.agencyProfile.findUnique({ where: { managerUserId: callerUserId } }),
      this.prisma.realEstateAgentProfile.findUnique({ where: { userId: callerUserId } }),
    ]);
    const isSelf = callerAgent?.id === agent.id;
    const isManager = !!callerAgency && agent.agencyId === callerAgency.id;
    if (!isSelf && !isManager) throw new NotFoundException('Agent not found.');
    const agencyId = agent.agencyId;
    if (!agencyId) return { removed: false as const };

    const unlinked = await this.prisma.$transaction(async (tx) => {
      const r = await tx.realEstateAgentProfile.updateMany({ where: { id: agent.id, agencyId }, data: { agencyId: null } });
      if (r.count === 0) return null; // someone else already ended it
      const l = await tx.propertyListing.updateMany({ where: { agentProfileId: agent.id, agencyId }, data: { agencyId: null } });
      await tx.agencyAgentInvite.updateMany({ where: { agencyId, agentProfileId: agent.id, status: 'ACCEPTED' }, data: { status: 'ENDED', respondedAt: new Date() } });
      await this.record(callerUserId, { agencyId, agentProfileId: agent.id, status: 'ENDED', by: isSelf ? 'AGENT' : 'MANAGER', listingsReverted: l.count }, tx);
      return l.count;
    });
    if (unlinked === null) return { removed: false as const };

    const agency = await this.prisma.agencyProfile.findUniqueOrThrow({ where: { id: agencyId }, select: { name: true, managerUserId: true } });
    if (isSelf) {
      await this.notify(agency.managerUserId, 'AGENCY_AGENT_LEFT', 'Agent left your agency', `${agent.displayName} left ${agency.name}.`, { agencyId, agentProfileId: agent.id });
    } else {
      await this.notify(agent.userId, 'AGENCY_AGENT_LEFT', 'Removed from agency', `${agency.name} removed you from their agency. Your listings stay with you.`, { agencyId, agentProfileId: agent.id });
    }
    return { removed: true as const };
  }

  // ---- the agent's deliberate, per-listing act ----
  /**
   * An agent puts ONE of their own listings under the agency they belong to. Joining an agency moves nothing;
   * this is the explicit act. The agent's act alone (the agency neither accepts nor refuses), but the property
   * OWNER is told, because the listing is theirs and it must not change hands invisibly; and the agent can
   * undo it (unassignListing), which is what makes telling the owner sufficient. Only a listing the agent
   * actually represents (listing.agentProfileId = this agent) can be assigned: no bulk path, no one else's listing.
   */
  async assignListing(agentUserId: string, listingId: string) {
    const agent = await this.agents.requirePublishableAgent(agentUserId);
    if (!agent.agencyId) throw new ConflictException('You do not belong to an agency.');
    const agency = await this.prisma.agencyProfile.findUniqueOrThrow({ where: { id: agent.agencyId }, select: { id: true, name: true, approvalStatus: true } });
    if (agency.approvalStatus !== 'APPROVED') throw new ConflictException('Your agency is not currently approved.');
    const listing = await this.prisma.propertyListing.findFirst({ where: { id: listingId, agentProfileId: agent.id }, select: { id: true, title: true, agencyId: true, ownerProfile: { select: { userId: true } } } });
    if (!listing) throw new NotFoundException('Listing not found.');
    if (listing.agencyId === agency.id) return { listingId, agencyId: agency.id, assigned: true as const }; // idempotent
    const { count } = await this.prisma.propertyListing.updateMany({
      where: { id: listingId, agentProfileId: agent.id, OR: [{ agencyId: null }, { agencyId: { not: agency.id } }] },
      data: { agencyId: agency.id },
    });
    if (count > 0) {
      await this.record(agentUserId, { agencyId: agency.id, agentProfileId: agent.id, listingId, status: 'LISTING_ASSIGNED' });
      await this.notify(listing.ownerProfile.userId, 'LISTING_AGENCY_ASSIGNED', 'Your listing is now handled by an agency', `${agent.displayName} has put your listing "${listing.title}" under ${agency.name}.`, { listingId, agencyId: agency.id, agentProfileId: agent.id });
    }
    return { listingId, agencyId: agency.id, assigned: true as const };
  }

  /** The agent takes the listing back out of the agency (the owner is told). */
  async unassignListing(agentUserId: string, listingId: string) {
    const agent = await this.agents.requireAgentProfile(agentUserId);
    const listing = await this.prisma.propertyListing.findFirst({ where: { id: listingId, agentProfileId: agent.id }, select: { id: true, title: true, agencyId: true, agency: { select: { name: true } }, ownerProfile: { select: { userId: true } } } });
    if (!listing) throw new NotFoundException('Listing not found.');
    if (!listing.agencyId) return { listingId, assigned: false as const }; // idempotent
    const { count } = await this.prisma.propertyListing.updateMany({ where: { id: listingId, agentProfileId: agent.id, agencyId: listing.agencyId }, data: { agencyId: null } });
    if (count > 0) {
      await this.record(agentUserId, { agencyId: listing.agencyId, agentProfileId: agent.id, listingId, status: 'LISTING_UNASSIGNED' });
      await this.notify(listing.ownerProfile.userId, 'LISTING_AGENCY_UNASSIGNED', 'Your listing is no longer under an agency', `${agent.displayName} has taken your listing "${listing.title}" out of ${listing.agency?.name ?? 'the agency'}.`, { listingId, agentProfileId: agent.id });
    }
    return { listingId, assigned: false as const };
  }
}
