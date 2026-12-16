import { Injectable, NotFoundException } from '@nestjs/common';
import { JOBS_PAGE_SIZE, RECENTLY_VIEWED_JOBS_MAX, applicationDeadlineOpenCutoff, isApplicationDeadlinePassed } from '@bmpl/shared';
import { Prisma } from '@bmpl/database';
import { PrismaService } from '../prisma/prisma.service';
import { JobsService } from './jobs.service';
import { EmployerService } from './employer.service';
import { visibleJobWhere } from './job-visibility';

export interface JobSearchQuery {
  q?: string;
  categorySlug?: string;
  district?: string;
  employmentType?: string;
  workArrangement?: string;
  remote?: boolean;
  salaryMin?: number;
  /** Upper bound: only jobs whose salary range starts at or below this (jobs that hide their salary are never matched). */
  salaryMax?: number;
  /** Case-insensitive contains on the listing city/town. */
  city?: string;
  /** Only jobs whose application deadline falls on or before this date (jobs with no deadline are excluded). */
  deadlineBefore?: Date;
  experienceLevel?: string;
  educationLevel?: string;
  postedWithinDays?: number;
  /** Only listings published strictly after this instant (used by saved-search alerts). */
  publishedAfter?: Date;
  /** Exclude postings by this user (saved-search alerts never report your own posting). */
  excludeUserId?: string;
  closingSoon?: boolean;
  sort?: string;
  page?: number;
}

/**
 * Public job discovery (M24): search/filter/sort over PUBLISHED jobs of APPROVED
 * employers only (drafts/rejected/closed/archived/suspended and expired listings are
 * excluded), the public job detail, deterministic related jobs, and the M20-style
 * saved + recently-viewed collections. No AI; salary respects its visibility.
 */
@Injectable()
export class JobDiscoveryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jobs: JobsService,
    private readonly employers: EmployerService,
  ) {}

  private baseWhere(): Prisma.JobListingWhereInput {
    return {
      ...visibleJobWhere(),
      // Search/listing alone also excludes an expired deadline (the deadline includes its
      // own day, Belize time) — publicDetail still resolves an expired job to say so (EXPIRED).
      OR: [{ applicationDeadline: null }, { applicationDeadline: { gte: applicationDeadlineOpenCutoff() } }],
    };
  }

  async publicSearch(query: JobSearchQuery) {
    const page = Math.max(1, query.page ?? 1);
    const pageSize = JOBS_PAGE_SIZE;
    const and: Prisma.JobListingWhereInput[] = [this.baseWhere()];
    if (query.q) {
      const c = { contains: query.q, mode: 'insensitive' as const };
      and.push({ OR: [{ title: c }, { description: c }, { employerProfile: { companyName: c } }, { city: c }, { skills: { some: { name: c } } }] });
    }
    if (query.categorySlug) and.push({ jobCategory: { slug: query.categorySlug } });
    if (query.district) and.push({ district: query.district as never });
    if (query.employmentType) and.push({ employmentType: query.employmentType as never });
    if (query.workArrangement) and.push({ workArrangement: query.workArrangement as never });
    if (query.remote) and.push({ OR: [{ workArrangement: 'REMOTE' }, { remoteEligible: true }] });
    if (query.experienceLevel) and.push({ experienceLevel: query.experienceLevel as never });
    if (query.educationLevel) and.push({ educationLevel: query.educationLevel as never });
    if (query.salaryMin != null) and.push({ OR: [{ salaryMaxMinor: { gte: BigInt(query.salaryMin) } }, { salaryMinMinor: { gte: BigInt(query.salaryMin) } }] });
    if (query.city) and.push({ city: { contains: query.city, mode: 'insensitive' } });
    if (query.salaryMax != null) and.push({ salaryVisibility: { not: 'HIDDEN' }, salaryMinMinor: { not: null, lte: BigInt(query.salaryMax) } });
    if (query.deadlineBefore) and.push({ applicationDeadline: { not: null, gte: applicationDeadlineOpenCutoff(), lte: query.deadlineBefore } });
    if (query.postedWithinDays != null) {
      const since = new Date();
      since.setUTCDate(since.getUTCDate() - query.postedWithinDays);
      and.push({ publishedAt: { gte: since } });
    }
    if (query.publishedAfter) and.push({ publishedAt: { gt: query.publishedAfter } });
    if (query.excludeUserId) and.push({ employerProfile: { userId: { not: query.excludeUserId } } });
    if (query.closingSoon) {
      const soon = new Date();
      soon.setUTCDate(soon.getUTCDate() + 7);
      and.push({ applicationDeadline: { not: null, lte: soon, gte: applicationDeadlineOpenCutoff() } });
    }
    const where: Prisma.JobListingWhereInput = { AND: and };
    const orderBy: Prisma.JobListingOrderByWithRelationInput =
      query.sort === 'deadline'
        ? { applicationDeadline: { sort: 'asc', nulls: 'last' } }
        : query.sort === 'salary_asc'
          ? { salaryMinMinor: { sort: 'asc', nulls: 'last' } }
          : query.sort === 'salary_desc'
            ? { salaryMaxMinor: { sort: 'desc', nulls: 'last' } }
            : { publishedAt: 'desc' };
    const [rows, total] = await Promise.all([
      this.prisma.jobListing.findMany({ where, orderBy, skip: (page - 1) * pageSize, take: pageSize, include: { employerProfile: { select: { companyName: true, slug: true, logoKey: true } }, jobCategory: { select: { name: true, slug: true } } } }),
      this.prisma.jobListing.count({ where }),
    ]);
    return {
      total,
      page,
      pageSize,
      items: rows.map((j) => ({ ...this.jobs.card(j), company: { name: j.employerProfile.companyName, slug: j.employerProfile.slug } })),
    };
  }

  async publicDetail(slug: string) {
    // A page that was public must still say so once it is over: PUBLISHED (even past its
    // deadline) and CLOSED listings of an approved employer resolve, with an explicit
    // availability. Drafts, rejected, archived and suspended listings still 404. Applying
    // is refused server-side for anything but an open listing (applications.service).
    const job = await this.prisma.jobListing.findFirst({
      where: { slug, ...visibleJobWhere({ includeClosed: true }) },
      select: { id: true, status: true, applicationDeadline: true },
    });
    if (!job) throw new NotFoundException('Job not found.');
    const availability: 'OPEN' | 'EXPIRED' | 'CLOSED' = job.status === 'CLOSED' ? 'CLOSED' : isApplicationDeadlinePassed(job.applicationDeadline) ? 'EXPIRED' : 'OPEN';
    const full = await this.jobs.serializeFull(job.id, false);
    const company = await this.employers.publicCompany((full.company as { slug: string }).slug).catch(() => null);
    const related = await this.related(job.id);
    return { ...full, availability, applicationsOpen: availability === 'OPEN', companyProfile: company, related };
  }

  private async related(jobId: string, limit = 6) {
    const job = await this.prisma.jobListing.findUnique({ where: { id: jobId }, select: { jobCategoryId: true, district: true } });
    if (!job) return [];
    const rows = await this.prisma.jobListing.findMany({
      where: { AND: [this.baseWhere(), { id: { not: jobId } }, { OR: [job.jobCategoryId ? { jobCategoryId: job.jobCategoryId } : {}, job.district ? { district: job.district } : {}] }] },
      orderBy: { publishedAt: 'desc' },
      take: limit,
      include: { employerProfile: { select: { companyName: true, slug: true } }, jobCategory: { select: { name: true, slug: true } } },
    });
    return rows.map((j) => ({ ...this.jobs.card(j), company: { name: j.employerProfile.companyName, slug: j.employerProfile.slug } }));
  }

  // ===========================================================================
  // Saved jobs (M20 pattern)
  // ===========================================================================
  private async assertViewableJob(jobId: string) {
    const j = await this.prisma.jobListing.findFirst({ where: { id: jobId, ...visibleJobWhere() }, select: { id: true } });
    if (!j) throw new NotFoundException('Job not found.');
  }

  async save(userId: string, jobId: string) {
    await this.assertViewableJob(jobId);
    try {
      await this.prisma.savedJob.create({ data: { userId, jobId } });
    } catch (e) {
      if (!(e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002')) throw e;
    }
    return { saved: true };
  }
  async unsave(userId: string, jobId: string) {
    await this.prisma.savedJob.deleteMany({ where: { userId, jobId } });
    return { saved: false };
  }
  async savedIds(userId: string) {
    // A job saved before its employer was flagged as a simulation account is no longer the seeker's to see.
    const rows = await this.prisma.savedJob.findMany({ where: { userId, job: { employerProfile: { isTest: false } } }, select: { jobId: true } });
    return { jobIds: rows.map((r) => r.jobId) };
  }
  async listSaved(userId: string) {
    const rows = await this.prisma.savedJob.findMany({ where: { userId, job: { employerProfile: { isTest: false } } }, orderBy: { createdAt: 'desc' }, take: 200, include: { job: { include: { employerProfile: { select: { companyName: true, slug: true } }, jobCategory: { select: { name: true, slug: true } } } } } });
    return {
      items: rows.map((r) => {
        const j = r.job;
        const closed = j.status !== 'PUBLISHED' || isApplicationDeadlinePassed(j.applicationDeadline);
        return { savedAt: r.createdAt, jobId: j.id, closed, ...this.jobs.card(j), status: j.status, company: { name: j.employerProfile.companyName, slug: j.employerProfile.slug } };
      }),
    };
  }

  async recordView(userId: string, jobId: string) {
    await this.assertViewableJob(jobId);
    await this.prisma.recentlyViewedJob.upsert({ where: { userId_jobId: { userId, jobId } }, create: { userId, jobId }, update: { viewedAt: new Date() } });
    const overflow = await this.prisma.recentlyViewedJob.findMany({ where: { userId }, orderBy: { viewedAt: 'desc' }, skip: RECENTLY_VIEWED_JOBS_MAX, select: { id: true } });
    if (overflow.length) await this.prisma.recentlyViewedJob.deleteMany({ where: { id: { in: overflow.map((r) => r.id) } } });
    return { ok: true };
  }
  async listRecentlyViewed(userId: string) {
    const rows = await this.prisma.recentlyViewedJob.findMany({ where: { userId, job: { employerProfile: { isTest: false } } }, orderBy: { viewedAt: 'desc' }, take: RECENTLY_VIEWED_JOBS_MAX, include: { job: { include: { employerProfile: { select: { companyName: true, slug: true } }, jobCategory: { select: { name: true, slug: true } } } } } });
    return {
      items: rows
        .filter((r) => r.job.status === 'PUBLISHED')
        .map((r) => ({ viewedAt: r.viewedAt, ...this.jobs.card(r.job), company: { name: r.job.employerProfile.companyName, slug: r.job.employerProfile.slug } })),
    };
  }
}
