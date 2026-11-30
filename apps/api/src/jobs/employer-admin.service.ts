import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { NotificationsService } from '../notifications/notifications.service';

export interface Actor {
  userId: string;
}

/**
 * Admin employer/company moderation (M24). Employer APPROVAL is via the existing
 * EMPLOYER role-application review; this covers company-profile visibility (suspend /
 * restore) independent of the role. Suspending an employer also suspends their live
 * listings so a suspended employer cannot keep public jobs running.
 */
@Injectable()
export class EmployerAdminService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
  ) {}

  async list(status?: string) {
    const rows = await this.prisma.employerProfile.findMany({
      where: status ? { approvalStatus: status as never } : {},
      orderBy: { createdAt: 'desc' },
      take: 200,
      include: { _count: { select: { jobs: true } } },
    });
    return rows.map((e) => ({ id: e.id, companyName: e.companyName, slug: e.slug, industry: e.industry, district: e.district, approvalStatus: e.approvalStatus, isTest: e.isTest, jobCount: e._count.jobs, createdAt: e.createdAt }));
  }

  async detail(id: string) {
    const e = await this.prisma.employerProfile.findUnique({ where: { id }, include: { _count: { select: { jobs: true } } } });
    if (!e) throw new NotFoundException('Employer not found.');
    const jobsByStatus = await this.prisma.jobListing.groupBy({ by: ['status'], where: { employerProfileId: id }, _count: { _all: true } });
    return { ...e, logoKey: undefined, bannerKey: undefined, jobCount: e._count.jobs, jobsByStatus: jobsByStatus.map((j) => ({ status: j.status, count: j._count._all })) };
  }

  async setApproval(actor: Actor, id: string, status: 'APPROVED' | 'SUSPENDED', reason?: string) {
    const e = await this.prisma.employerProfile.findUnique({ where: { id } });
    if (!e) throw new NotFoundException('Employer not found.');
    await this.prisma.employerProfile.update({ where: { id }, data: { approvalStatus: status } });
    if (status === 'SUSPENDED') {
      // Take their live listings offline so a suspended employer runs no public jobs.
      await this.prisma.jobListing.updateMany({ where: { employerProfileId: id, status: 'PUBLISHED' }, data: { status: 'SUSPENDED' } });
    }
    await this.audit.record({ action: 'EMPLOYER_PROFILE_UPSERTED', actorId: actor.userId, newValue: { employerProfileId: id, approvalStatus: status, reason: reason ?? null } });
    await this.notifications.createInApp({ userId: e.userId, type: 'ACCOUNT', category: 'ACCOUNT', title: status === 'SUSPENDED' ? 'Employer account suspended' : 'Employer account restored', body: reason ? `${status}: ${reason}` : `Your employer account was ${status.toLowerCase()}.`, data: { employerProfileId: id } });
    return this.detail(id);
  }

  /**
   * Designate an employer/company as a SIMULATION account, or back to real
   * (BMPL-148). Mirrors VendorService.setTestMode exactly in spirit — admin-set
   * only, nothing employer- or job-seeker-facing can set it — but a
   * JobApplication carries no `isTest` of its own to compare "the other side
   * of the boundary" against (there is no isTest money/order here to derive
   * one from), so this refuses ANY flip, in either direction, once a real
   * applicant has engaged with this employer at all, rather than trying to
   * tell a test applicant from a real one.
   */
  async setTestMode(actor: Actor, id: string, isTest: boolean, reason?: string) {
    const e = await this.prisma.employerProfile.findUnique({ where: { id }, select: { id: true, companyName: true, isTest: true } });
    if (!e) throw new NotFoundException('Employer not found.');
    if (e.isTest === isTest) return { id: e.id, companyName: e.companyName, isTest };

    const applicationCount = await this.prisma.jobApplication.count({ where: { job: { employerProfileId: id } } });
    if (applicationCount > 0) {
      throw new BadRequestException(
        `This employer already has ${applicationCount} job application(s) against it. Create a separate employer account for simulations.`,
      );
    }

    const updated = await this.prisma.employerProfile.update({ where: { id }, data: { isTest } });
    await this.audit.record({ action: 'EMPLOYER_TEST_MODE_CHANGED', actorId: actor.userId, newValue: { employerProfileId: id, isTest, reason: reason ?? null } });
    return { id: updated.id, companyName: updated.companyName, isTest: updated.isTest };
  }

  /**
   * Delete an employer/company profile (BMPL-148). Honest about the
   * consequence rather than silently orphaning or cascading real data away:
   * cascades (schema FK) take every one of this employer's job listings,
   * applications, interviews, questions, etc. with it, so this is refused
   * outright — not "ask again" — for any employer that is NOT flagged
   * isTest and already has at least one job listing or application. A real
   * employer with real history is suspended (see setApproval), never deleted;
   * a test fixture, or a real employer that never posted anything, has
   * nothing behind it to lose.
   */
  async remove(actor: Actor, id: string) {
    const e = await this.prisma.employerProfile.findUnique({
      where: { id },
      select: { id: true, companyName: true, isTest: true, _count: { select: { jobs: true } } },
    });
    if (!e) throw new NotFoundException('Employer not found.');

    const applicationCount = await this.prisma.jobApplication.count({ where: { job: { employerProfileId: id } } });
    if (!e.isTest && (e._count.jobs > 0 || applicationCount > 0)) {
      throw new BadRequestException(
        `This employer has ${e._count.jobs} job listing(s) and ${applicationCount} application(s) and is not flagged as test data. Deleting it would permanently destroy that history. Suspend the employer instead, or flag it isTest first if this really is simulation data.`,
      );
    }

    await this.prisma.employerProfile.delete({ where: { id } });
    await this.audit.record({
      action: 'EMPLOYER_PROFILE_DELETED',
      actorId: actor.userId,
      newValue: { employerProfileId: id, companyName: e.companyName, wasTest: e.isTest, jobsDeleted: e._count.jobs, applicationsDeleted: applicationCount },
    });
    return { deleted: true, id };
  }
}
