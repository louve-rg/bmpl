import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  PERMISSION_BUNDLES,
  ROLE_DEFINITIONS,
  type Permission,
  type RoleCode,
} from '@bmpl/shared';
import { templates } from '@bmpl/notifications';
import { isSelfAction } from '@bmpl/authorization';
import type { Prisma } from '@bmpl/database';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import type { AuditQueryInput } from '@bmpl/validation';
import { NotificationsService } from '../notifications/notifications.service';
import { StorageService } from '../storage/storage.service';

interface Actor {
  userId: string;
  ipAddress?: string;
  sessionId?: string;
}

@Injectable()
export class AdminService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
    private readonly storage: StorageService,
  ) {}

  async dashboardSummary() {
    const [totalUsers, pendingApplications, moreInfoApplications, suspendedUsers, suspendedRoles] =
      await Promise.all([
        this.prisma.user.count(),
        this.prisma.roleApplication.count({ where: { status: 'PENDING' } }),
        this.prisma.roleApplication.count({ where: { status: 'MORE_INFO_REQUIRED' } }),
        this.prisma.user.count({ where: { status: 'SUSPENDED' } }),
        this.prisma.userRole.count({ where: { status: 'SUSPENDED' } }),
      ]);
    return {
      totalUsers,
      pendingApplications,
      moreInfoApplications,
      suspendedUsers,
      suspendedRoles,
    };
  }

  async searchUsers(params: {
    query?: string;
    status?: 'ACTIVE' | 'SUSPENDED' | 'DEACTIVATED';
    page: number;
    pageSize: number;
  }) {
    const where: Prisma.UserWhereInput = {
      ...(params.status ? { status: params.status } : {}),
      ...(params.query
        ? {
            OR: [
              { email: { contains: params.query, mode: 'insensitive' } },
              { firstName: { contains: params.query, mode: 'insensitive' } },
              { lastName: { contains: params.query, mode: 'insensitive' } },
            ],
          }
        : {}),
    };
    const [total, items] = await Promise.all([
      this.prisma.user.count({ where }),
      this.prisma.user.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (params.page - 1) * params.pageSize,
        take: params.pageSize,
        select: {
          id: true,
          email: true,
          firstName: true,
          lastName: true,
          status: true,
          district: true,
          createdAt: true,
          roles: { select: { roleCode: true, status: true } },
        },
      }),
    ]);
    return { total, page: params.page, pageSize: params.pageSize, items };
  }

  async getUser(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      include: {
        roles: true,
        adminPermissions: true,
        roleApplications: {
          orderBy: { createdAt: 'desc' },
          include: { reviews: { orderBy: { createdAt: 'asc' } } },
        },
      },
    });
    if (!user) throw new NotFoundException('User not found.');
    const { passwordHash, ...safe } = user;
    void passwordHash;
    return safe;
  }

  async applicationQueue(status?: 'PENDING' | 'MORE_INFO_REQUIRED') {
    // isTest (BMPL-148): every role's applications share this one queue, and
    // it had no way to tell a rehearsal applicant from a real one — a UAT
    // audit walk left several permanent PENDING rows an admin could only
    // identify by the applicant's own chosen email/name pattern. No new
    // column: User.isTest already exists, is already admin-set, and this
    // query already joins to `user` — this just selects a field that was
    // already in reach. Every role type, not just EMPLOYER: the gap is
    // identical for VENDOR/DELIVERY_DRIVER/etc., just never audited at this
    // scale before.
    return this.prisma.roleApplication.findMany({
      where: { status: status ?? { in: ['PENDING', 'MORE_INFO_REQUIRED'] } },
      orderBy: { submittedAt: 'asc' },
      include: {
        user: { select: { id: true, email: true, firstName: true, lastName: true, isTest: true } },
        documents: { select: { id: true, label: true } },
      },
    });
  }

  async getApplication(applicationId: string) {
    const application = await this.prisma.roleApplication.findUnique({
      where: { id: applicationId },
      include: {
        // isTest: same reasoning as applicationQueue above — the detail view
        // an admin actually decides from should carry the same label the
        // queue does.
        user: {
          select: { id: true, email: true, firstName: true, lastName: true, district: true, isTest: true },
        },
        documents: true,
        reviews: {
          orderBy: { createdAt: 'asc' },
          include: { reviewer: { select: { id: true, firstName: true, lastName: true } } },
        },
      },
    });
    if (!application) throw new NotFoundException('Application not found.');
    return application;
  }

  /** Short-lived signed URL to view ONE private document (rule #6). */
  async getDocumentUrl(documentId: string) {
    const doc = await this.prisma.roleApplicationDocument.findUnique({
      where: { id: documentId },
    });
    if (!doc) throw new NotFoundException('Document not found.');
    return this.storage.presignDownload(doc.storageKey, 'private');
  }

  // ---- Review actions -------------------------------------------------------

  private roleLabel(code: RoleCode): string {
    return ROLE_DEFINITIONS[code].label;
  }

  private async loadDecidableApplication(applicationId: string, actor: Actor) {
    const application = await this.prisma.roleApplication.findUnique({
      where: { id: applicationId },
    });
    if (!application) throw new NotFoundException('Application not found.');
    // Rule #3: a user must never review/approve their OWN application.
    if (isSelfAction(actor.userId, application.userId)) {
      throw new ForbiddenException('You cannot review your own role application.');
    }
    if (!['PENDING', 'MORE_INFO_REQUIRED'].includes(application.status)) {
      throw new BadRequestException('This application has already been decided.');
    }
    return application;
  }

  async approve(applicationId: string, actor: Actor, note?: string) {
    const application = await this.loadDecidableApplication(applicationId, actor);
    const roleCode = application.roleCode as RoleCode;

    await this.prisma.$transaction(async (tx) => {
      // MDF-301: a DELIVERY_DRIVER approval must not commit unless the
      // applicant already has a DriverProfile row. Role approval and profile
      // creation used to be two unrelated flows (the profile form at
      // driver.service.ts's upsertProfile() is open to "any customer
      // (applying)", independent of this application's lifecycle) that could
      // complete in either order or never both — an account could become a
      // fully APPROVED driver with no profile, and every driver page then
      // refuses it (DriverService.ownProfileOrThrow). Checked inside the same
      // transaction the approval itself commits in, so the two can never
      // drift apart again: no profile, no commit, application stays decidable.
      if (roleCode === 'DELIVERY_DRIVER') {
        const profile = await tx.driverProfile.findUnique({
          where: { userId: application.userId },
          select: { id: true },
        });
        if (!profile) {
          throw new BadRequestException(
            'This applicant has not completed their driver profile (vehicle, licence, photo) yet — cannot approve until they do.',
          );
        }
      }
      await tx.roleApplication.update({
        where: { id: applicationId },
        data: {
          status: 'APPROVED',
          decidedAt: new Date(),
          reviews: {
            create: {
              action: 'APPROVED',
              reviewerId: actor.userId,
              note: note ?? null,
              fromStatus: application.status,
              toStatus: 'APPROVED',
            },
          },
        },
      });
      await tx.userRole.update({
        where: { userId_roleCode: { userId: application.userId, roleCode } },
        data: { status: 'APPROVED', approvedAt: new Date(), statusReason: null },
      });
      await this.audit.record(
        {
          action: 'ROLE_APPROVED',
          actorId: actor.userId,
          targetUserId: application.userId,
          targetRole: roleCode,
          previousValue: { status: application.status },
          newValue: { status: 'APPROVED' },
          reason: note ?? null,
          ipAddress: actor.ipAddress,
          sessionId: actor.sessionId,
        },
        tx,
      );
      const tpl = templates.roleApproved(this.roleLabel(roleCode));
      await this.notifications.createInApp(
        {
          userId: application.userId,
          type: 'ROLE_STATUS',
          event: 'ROLE_STATUS_CHANGED',
          title: tpl.title,
          body: tpl.body,
          data: { roleCode, applicationId },
        },
        tx,
      );
    });
    return { ok: true };
  }

  async reject(applicationId: string, actor: Actor, reason: string) {
    const application = await this.loadDecidableApplication(applicationId, actor);
    const roleCode = application.roleCode as RoleCode;

    await this.prisma.$transaction(async (tx) => {
      await tx.roleApplication.update({
        where: { id: applicationId },
        data: {
          status: 'REJECTED',
          decidedAt: new Date(),
          reviews: {
            create: {
              action: 'REJECTED',
              reviewerId: actor.userId,
              note: reason,
              fromStatus: application.status,
              toStatus: 'REJECTED',
            },
          },
        },
      });
      await tx.userRole.update({
        where: { userId_roleCode: { userId: application.userId, roleCode } },
        data: { status: 'REJECTED', statusReason: reason },
      });
      await this.audit.record(
        {
          action: 'ROLE_REJECTED',
          actorId: actor.userId,
          targetUserId: application.userId,
          targetRole: roleCode,
          previousValue: { status: application.status },
          newValue: { status: 'REJECTED' },
          reason,
          ipAddress: actor.ipAddress,
          sessionId: actor.sessionId,
        },
        tx,
      );
      const tpl = templates.roleRejected(this.roleLabel(roleCode), reason);
      await this.notifications.createInApp(
        {
          userId: application.userId,
          type: 'ROLE_STATUS',
          event: 'ROLE_STATUS_CHANGED',
          title: tpl.title,
          body: tpl.body,
          data: { roleCode, applicationId },
        },
        tx,
      );
    });
    return { ok: true };
  }

  async requestMoreInfo(applicationId: string, actor: Actor, message: string) {
    const application = await this.loadDecidableApplication(applicationId, actor);
    const roleCode = application.roleCode as RoleCode;

    await this.prisma.$transaction(async (tx) => {
      await tx.roleApplication.update({
        where: { id: applicationId },
        data: {
          status: 'MORE_INFO_REQUIRED',
          reviews: {
            create: {
              action: 'MORE_INFO_REQUESTED',
              reviewerId: actor.userId,
              note: message,
              fromStatus: application.status,
              toStatus: 'MORE_INFO_REQUIRED',
            },
          },
        },
      });
      await tx.userRole.update({
        where: { userId_roleCode: { userId: application.userId, roleCode } },
        data: { status: 'MORE_INFO_REQUIRED', statusReason: message },
      });
      await this.audit.record(
        {
          action: 'ROLE_APPLICATION_MORE_INFO_REQUESTED',
          actorId: actor.userId,
          targetUserId: application.userId,
          targetRole: roleCode,
          newValue: { status: 'MORE_INFO_REQUIRED' },
          reason: message,
          ipAddress: actor.ipAddress,
          sessionId: actor.sessionId,
        },
        tx,
      );
      const tpl = templates.roleMoreInfo(this.roleLabel(roleCode), message);
      await this.notifications.createInApp(
        {
          userId: application.userId,
          type: 'ROLE_APPLICATION',
          event: 'ROLE_MORE_INFO_REQUESTED',
          title: tpl.title,
          body: tpl.body,
          data: { roleCode, applicationId },
        },
        tx,
      );
    });
    return { ok: true };
  }

  // ---- Role status management (independent of the application) --------------

  private async changeRoleStatus(
    actor: Actor,
    userId: string,
    roleCode: RoleCode,
    to: 'SUSPENDED' | 'APPROVED' | 'REVOKED',
    reason: string | undefined,
    auditAction: 'ROLE_SUSPENDED' | 'ROLE_RESTORED' | 'ROLE_REVOKED',
  ) {
    if (isSelfAction(actor.userId, userId)) {
      throw new ForbiddenException('You cannot change the status of your own role.');
    }
    // Admin roles (ADMIN, SUPER_ADMIN, SUPPORT_AGENT) are a staff-privilege axis,
    // not a customer-facing moderation target — changing one through this door
    // would be a privilege-escalation surface for the same reason the
    // permission-granting UI was declined.
    if (ROLE_DEFINITIONS[roleCode].isAdminRole) {
      throw new ForbiddenException('Admin roles cannot be changed through this endpoint.');
    }
    const userRole = await this.prisma.userRole.findUnique({
      where: { userId_roleCode: { userId, roleCode } },
    });
    if (!userRole) throw new NotFoundException('The user does not hold that role.');

    await this.prisma.$transaction(async (tx) => {
      await tx.userRole.update({
        where: { userId_roleCode: { userId, roleCode } },
        data: {
          status: to,
          statusReason: reason ?? null,
          suspendedAt: to === 'SUSPENDED' ? new Date() : null,
          revokedAt: to === 'REVOKED' ? new Date() : null,
          approvedAt: to === 'APPROVED' ? new Date() : userRole.approvedAt,
        },
      });
      await this.audit.record(
        {
          action: auditAction,
          actorId: actor.userId,
          targetUserId: userId,
          targetRole: roleCode,
          previousValue: { status: userRole.status },
          newValue: { status: to },
          reason: reason ?? null,
          ipAddress: actor.ipAddress,
          sessionId: actor.sessionId,
        },
        tx,
      );
      // Every outcome here tells the affected user (BMPL-231) — SUSPENDED
      // already did; REVOKED and RESTORED reached this same function and got
      // an audit row but no notification, so a revocation (the more severe
      // action) was silent while a suspension was not.
      const tpl =
        to === 'SUSPENDED'
          ? templates.roleSuspended(this.roleLabel(roleCode), reason ?? '')
          : to === 'REVOKED'
            ? templates.roleRevoked(this.roleLabel(roleCode), reason ?? '')
            : templates.roleRestored(this.roleLabel(roleCode));
      await this.notifications.createInApp(
        { userId, type: 'ROLE_STATUS', event: 'ROLE_STATUS_CHANGED', title: tpl.title, body: tpl.body, data: { roleCode } },
        tx,
      );
    });

    // If the suspended/revoked role was the user's active role, fall back to
    // CUSTOMER — except when CUSTOMER is itself the role just suspended/revoked
    // (MDF-3): falling back to the very role this function just marked
    // SUSPENDED/REVOKED would leave the user active as a role that can no
    // longer pass any guard, which is wrong independent of which roles the
    // guard chain itself happens to accept. Clear to null instead — the
    // schema's own un-set default — rather than inventing a second role to
    // pick.
    if (to !== 'APPROVED') {
      await this.prisma.user.updateMany({
        where: { id: userId, activeRoleCode: roleCode },
        data: { activeRoleCode: roleCode === 'CUSTOMER' ? null : 'CUSTOMER' },
      });
    }
    return { ok: true };
  }

  suspendRole(actor: Actor, userId: string, roleCode: RoleCode, reason: string) {
    return this.changeRoleStatus(actor, userId, roleCode, 'SUSPENDED', reason, 'ROLE_SUSPENDED');
  }

  restoreRole(actor: Actor, userId: string, roleCode: RoleCode, note?: string) {
    return this.changeRoleStatus(actor, userId, roleCode, 'APPROVED', note, 'ROLE_RESTORED');
  }

  revokeRole(actor: Actor, userId: string, roleCode: RoleCode, reason: string) {
    return this.changeRoleStatus(actor, userId, roleCode, 'REVOKED', reason, 'ROLE_REVOKED');
  }

  // ---- Account status -------------------------------------------------------

  async suspendUser(actor: Actor, userId: string, reason: string) {
    if (isSelfAction(actor.userId, userId)) {
      throw new ForbiddenException('You cannot suspend your own account.');
    }
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw new NotFoundException('User not found.');

    await this.prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { id: userId },
        data: { status: 'SUSPENDED', suspendedAt: new Date(), suspendedReason: reason },
      });
      await this.audit.record(
        {
          action: 'USER_SUSPENDED',
          actorId: actor.userId,
          targetUserId: userId,
          previousValue: { status: user.status },
          newValue: { status: 'SUSPENDED' },
          reason,
          ipAddress: actor.ipAddress,
          sessionId: actor.sessionId,
        },
        tx,
      );
    });
    // Revoke all sessions so suspension takes effect immediately (rule #8).
    await this.prisma.session.updateMany({
      where: { userId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    return { ok: true };
  }

  async restoreUser(actor: Actor, userId: string) {
    if (isSelfAction(actor.userId, userId)) {
      throw new ForbiddenException('You cannot restore your own account.');
    }
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw new NotFoundException('User not found.');
    // ACCT-DELETED-ACCOUNT-RESURRECTION: suspension and deletion both land on
    // this same row (status + a suspendedAt/suspendedReason pair vs. status +
    // deletedAt), and before this check this method could not tell them
    // apart — it set status back to ACTIVE on either one. A suspension is
    // this platform's decision and reversible by this platform; deletion is
    // the account owner's own decision to be erased, and nothing here gets
    // to override that unilaterally. deletedAt is therefore checked on its
    // own, never folded into the suspendedAt/suspendedReason reset above.
    if (user.deletedAt) {
      throw new ConflictException(
        'This account was deleted by its owner and cannot be restored.',
      );
    }
    await this.prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { id: userId },
        data: { status: 'ACTIVE', suspendedAt: null, suspendedReason: null },
      });
      await this.audit.record(
        {
          action: 'USER_RESTORED',
          actorId: actor.userId,
          targetUserId: userId,
          previousValue: { status: user.status },
          newValue: { status: 'ACTIVE' },
          ipAddress: actor.ipAddress,
          sessionId: actor.sessionId,
        },
        tx,
      );
    });
    return { ok: true };
  }

  // ---- Audit + permissions --------------------------------------------------

  /**
   * Audit rows have no shipment column: depending on who wrote them they carry
   * `shipmentId`, the tracking `reference`, or only a `legId`, in newValue or
   * previousValue. All of them are matched. Rows that record only a payment or
   * hold id are not reachable from a shipment.
   */
  private async auditShipmentFilter(key: string): Promise<Prisma.AuditLogWhereInput[]> {
    const shipment = await this.prisma.shipment.findFirst({
      where: { OR: [{ id: key }, { reference: key }] },
      select: { id: true, reference: true, legs: { select: { id: true } } },
    });
    if (!shipment) return [];
    const matches: [string, string][] = [
      ['shipmentId', shipment.id],
      ['reference', shipment.reference],
      ...shipment.legs.map((l): [string, string] => ['legId', l.id]),
    ];
    return matches.flatMap(([field, value]) => [
      { newValue: { path: [field], equals: value } },
      { previousValue: { path: [field], equals: value } },
    ]);
  }

  async listAudit(params: AuditQueryInput) {
    const where: Prisma.AuditLogWhereInput = {
      targetUserId: params.targetUserId,
      action: params.action,
      // An empty OR matches nothing, so an unknown shipment returns no rows.
      ...(params.shipment ? { OR: await this.auditShipmentFilter(params.shipment) } : {}),
    };
    const [total, items] = await Promise.all([
      this.prisma.auditLog.count({ where }),
      this.prisma.auditLog.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (params.page - 1) * params.pageSize,
        take: params.pageSize,
        include: {
          actor: { select: { id: true, firstName: true, lastName: true, email: true } },
          targetUser: { select: { id: true, firstName: true, lastName: true, email: true } },
        },
      }),
    ]);
    return { total, page: params.page, pageSize: params.pageSize, items };
  }

  async getPermissions(userId: string): Promise<Permission[]> {
    const grants = await this.prisma.adminPermissionGrant.findMany({ where: { userId } });
    return grants.map((g) => g.permission as Permission);
  }

  /** Set a user's admin permissions (SUPER_ADMIN only). Fully audited. */
  async setPermissions(actor: Actor, userId: string, permissions: Permission[]) {
    const previous = await this.getPermissions(userId);
    // BMPL-336: this is a full-set REPLACE, not a single grant or a single
    // revoke, so one call can do both at once (e.g. swap 'orders.read' for
    // 'orders.manage' in the same save). ADMIN_PERMISSION_GRANTED and
    // ADMIN_PERMISSION_REVOKED already exist as two SEPARATE audit actions
    // (unlike HUB_HOURS_CHANGED/ROUTE_SCHEDULE_CHANGED, which deliberately
    // fold every verb for their surface into ONE action with the verb
    // travelling in newValue) — so folding a mixed call into a single
    // ADMIN_PERMISSION_GRANTED row, as the code did before this fix, isn't a
    // simplification, it's a false statement: an admin who had every
    // permission REVOKED reads "GRANTED" on their own audit row. The
    // before/after arrays being present doesn't rescue this — the action
    // field is what a reader scans first, and it is what BMPL-232's own
    // ADMIN_SECURITY_ALERT sits right next to in the same investigation.
    // Fix: write one row per direction that actually happened (added,
    // removed, or both — two rows for a mixed call), and write NONE when the
    // set didn't actually change, because a no-op save is not a grant either.
    const added = permissions.filter((p) => !previous.includes(p));
    const removed = previous.filter((p) => !permissions.includes(p));
    await this.prisma.$transaction(async (tx) => {
      await tx.adminPermissionGrant.deleteMany({ where: { userId } });
      if (permissions.length > 0) {
        await tx.adminPermissionGrant.createMany({
          data: permissions.map((permission) => ({
            userId,
            permission,
            grantedById: actor.userId,
          })),
        });
      }
      if (added.length > 0) {
        await this.audit.record(
          {
            action: 'ADMIN_PERMISSION_GRANTED',
            actorId: actor.userId,
            targetUserId: userId,
            previousValue: { permissions: previous },
            newValue: { permissions, added },
            ipAddress: actor.ipAddress,
            sessionId: actor.sessionId,
          },
          tx,
        );
      }
      if (removed.length > 0) {
        await this.audit.record(
          {
            action: 'ADMIN_PERMISSION_REVOKED',
            actorId: actor.userId,
            targetUserId: userId,
            previousValue: { permissions: previous },
            newValue: { permissions, removed },
            ipAddress: actor.ipAddress,
            sessionId: actor.sessionId,
          },
          tx,
        );
      }
      // BMPL-232 (owner ruling 4): a change to what an admin account can do is
      // one of the concrete, auditable security events the ruling names —
      // no heuristic, no threshold, just restating a change that already
      // happened. admin.manage is SUPER_ADMIN-only, so this reaches every
      // other holder of that power, including the actor. Skipped on a true
      // no-op (added and removed both empty) — nothing changed, so there is
      // nothing to alert anyone about.
      if (added.length > 0 || removed.length > 0) {
        await this.notifications.notifyAdmins(
          'admin.manage',
          {
            type: 'SECURITY',
            category: 'SECURITY',
            event: 'ADMIN_SECURITY_ALERT',
            title: 'Admin permissions changed',
            body: 'An admin permission set was changed. Check the audit log for the before/after and who made the change.',
            data: { targetUserId: userId, previousPermissions: previous, newPermissions: permissions, added, removed },
          },
          tx,
        );
      }
    });
    return { permissions };
  }

  /** Convenience for seeding/tests: apply a named permission bundle. */
  bundle(name: keyof typeof PERMISSION_BUNDLES): Permission[] {
    return PERMISSION_BUNDLES[name] ?? [];
  }
  /**
   * Mark (or unmark) a user as a simulation account.
   *
   * This is the switch that lets an account fund its wallet with test money, so
   * it is admin-only, audited with a reason, and never settable by the user
   * themselves. Everything downstream — wallet funding, order isTest, ledger
   * isTest — reads it rather than trusting a request.
   */
  async setTestFlag(actor: Actor, userId: string, isTest: boolean, reason: string) {
    const before = await this.prisma.user.findUnique({ where: { id: userId }, select: { id: true, email: true, isTest: true } });
    if (!before) throw new NotFoundException('User not found.');
    if (before.isTest === isTest) return { userId, isTest, changed: false };

    // The S2 lesson, applied to riders: a booking snapshots the rider's side of
    // the simulation boundary at creation, so flipping the rider while they
    // hold live bookings would leave a real person booked on a rehearsal
    // departure (or the reverse). Settled history keeps its flag; live
    // reservations block the flip.
    const openBookings = await this.prisma.passengerBooking.count({
      where: { passengerUserId: userId, status: { in: ['REQUESTED', 'CONFIRMED'] } },
    });
    if (openBookings > 0) {
      throw new BadRequestException(
        `This person has ${openBookings} open passenger booking(s). Cancel or complete them before changing test mode.`,
      );
    }

    const user = await this.prisma.user.update({ where: { id: userId }, data: { isTest }, select: { id: true, email: true, isTest: true } });
    await this.audit.record({
      action: 'USER_TEST_FLAG_CHANGED',
      actorId: actor.userId,
      targetUserId: userId,
      ipAddress: actor.ipAddress ?? null,
      sessionId: actor.sessionId ?? null,
      reason,
      previousValue: { isTest: before.isTest },
      newValue: { isTest: user.isTest },
    });
    return { userId: user.id, email: user.email, isTest: user.isTest, changed: true };
  }

}
