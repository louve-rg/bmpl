import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { isAllowedResumeMime, MAX_RESUME_BYTES, MAX_RESUMES_PER_SEEKER, STORAGE_PREFIX } from '@bmpl/shared';
import type {
  JobSeekerCertificationInput,
  JobSeekerEducationInput,
  JobSeekerExperienceInput,
  JobSeekerLanguageInput,
  JobSeekerSkillInput,
  JobSeekerWorkCategoriesInput,
  ResumeConfirmInput,
  UpsertJobSeekerProfileInput,
} from '@bmpl/validation';
import { Prisma } from '@bmpl/database';
import { PrismaService } from '../prisma/prisma.service';
import { StorageService } from '../storage/storage.service';
import { UploadIngestService } from '../storage/upload-ingest.service';
import { AuditService } from '../audit/audit.service';

export interface Actor {
  userId: string;
  status?: string;
}

/**
 * Job-seeker profile (M24). A normalized employment profile with child skills/
 * education/experience/certifications/languages and PRIVATE résumés. Own-account
 * only; visibility gates exposure of the structured profile (default
 * EMPLOYERS_ONLY, MDF-1621) — EMPLOYERS_ONLY scopes to an employer holding
 * THIS seeker's own application, never employers in general. Creating a
 * profile grants the auto-approved JOB_SEEKER role so the switcher/dashboard appear.
 */
@Injectable()
export class JobSeekerService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly ingest: UploadIngestService,
    private readonly audit: AuditService,
  ) {}

  private async ensureJobSeekerRole(userId: string) {
    // JOB_SEEKER requires no approval (auto-granted) — a direct grant matches policy.
    await this.prisma.userRole.upsert({
      where: { userId_roleCode: { userId, roleCode: 'JOB_SEEKER' } },
      create: { userId, roleCode: 'JOB_SEEKER', status: 'APPROVED', approvedAt: new Date() },
      update: {},
    });
  }

  async upsertProfile(actor: Actor, dto: UpsertJobSeekerProfileInput) {
    if (actor.status && actor.status !== 'ACTIVE') throw new ForbiddenException('Your account cannot manage a job-seeker profile.');
    const data = {
      preferredName: dto.preferredName,
      legalName: dto.legalName ?? undefined,
      headline: dto.headline ?? undefined,
      summary: dto.summary ?? undefined,
      district: dto.district ?? undefined,
      contactEmail: dto.contactEmail ?? undefined,
      contactPhone: dto.contactPhone ?? undefined,
      employmentStatus: dto.employmentStatus ?? undefined,
      preferredTypes: dto.preferredTypes ?? undefined,
      preferredDistricts: dto.preferredDistricts ?? undefined,
      remotePreference: dto.remotePreference ?? undefined,
      availabilityDate: dto.availabilityDate ?? undefined,
      salaryExpectMinor: dto.salaryExpectMinor == null ? undefined : BigInt(dto.salaryExpectMinor),
      salaryPeriod: dto.salaryPeriod ?? undefined,
      salaryExpectPublic: dto.salaryExpectPublic ?? undefined,
      visibility: dto.visibility ?? undefined,
    };
    const profile = await this.prisma.jobSeekerProfile.upsert({
      where: { userId: actor.userId },
      create: { userId: actor.userId, ...data, preferredName: dto.preferredName },
      update: data,
    });
    await this.ensureJobSeekerRole(actor.userId);
    await this.audit.record({ action: 'JOB_SEEKER_PROFILE_UPSERTED', actorId: actor.userId, newValue: { profileId: profile.id } });
    return this.getOwn(actor.userId);
  }

  private async requireProfile(userId: string) {
    const p = await this.prisma.jobSeekerProfile.findUnique({ where: { userId } });
    if (!p) throw new NotFoundException('Create your job-seeker profile first.');
    return p;
  }

  async getOwn(userId: string) {
    const p = await this.prisma.jobSeekerProfile.findUnique({
      where: { userId },
      include: {
        skills: { orderBy: { name: 'asc' } },
        education: { orderBy: { startYear: 'desc' } },
        experience: { orderBy: { startDate: 'desc' } },
        certifications: { orderBy: { issuedYear: 'desc' } },
        languages: { orderBy: { name: 'asc' } },
        resumes: { orderBy: { createdAt: 'desc' } },
        workCategories: { include: { jobCategory: { select: { id: true, name: true, slug: true } } }, orderBy: { jobCategory: { name: 'asc' } } },
      },
    });
    if (!p) return null;
    return { ...p, salaryExpectMinor: p.salaryExpectMinor == null ? null : Number(p.salaryExpectMinor), resumes: await this.serializeResumes(p.resumes) };
  }

  /**
   * Employer-facing projection (EMPLOYER-PROFILE-PROJECTION). An ALLOWLIST,
   * never a reuse of `getOwn()`: `getOwn()` is OWNER-shaped — it spreads every
   * column and lists every résumé, which is correct for the seeker looking at
   * their own data and was the whole bug when reused for an employer. A field
   * reaches an employer only because it is named below; a field added to
   * `JobSeekerProfile` next month is NOT shared until someone deliberately
   * adds it here — the unsafe direction (shared) must never be the default.
   *
   * Two separate consents gate two separate things:
   * - `visibility` (checked by the caller, `ApplicationsService.applicantProfileFor`,
   *   before this ever runs) gates the profile as a whole.
   * - `salaryExpectPublic` gates ONLY the salary figure and its two
   *   companions (currency, period) — a narrower consent the seeker gave
   *   about money specifically, independent of the profile-wide visibility
   *   choice. A `false` default means most profiles withhold it.
   *
   * Résumés are deliberately absent — an employer's access to a résumé FILE
   * is `ApplicationsService.employerResumeUrl`, scoped to the one résumé
   * attached to THEIR application, never this profile-wide list.
   *
   * `contactEmail`/`contactPhone`: INCLUDE. The seeker applied to this
   * employer — the employer is not browsing them — and EMPLOYERS_ONLY exists
   * precisely so an employer in that relationship can make contact. The
   * employer already sees the account email on this screen regardless
   * (`applicant.email`), so withholding `contactEmail` protected nothing.
   *
   * `legalName`: EXCLUDE, permanently — not pending. `preferredName` already
   * serves every display need this screen has; a legal name is identity data
   * whose use arises at hire/onboarding, which this product does not model
   * here. There is no screen behind it, so shipping it would only widen what
   * a third party holds for no feature gained.
   *
   * `photoKey` and `visibility` itself remain excluded: `photoKey` has zero
   * signed-URL builder or presign route anywhere in this codebase, on either
   * side — not a privacy call, a field with no feature behind it (tracked
   * separately as a product gap). `visibility` is a seeker-side setting with
   * nothing for an employer to do with it.
   */
  async getForEmployer(userId: string) {
    const p = await this.prisma.jobSeekerProfile.findUnique({
      where: { userId },
      select: {
        preferredName: true,
        headline: true,
        summary: true,
        district: true,
        contactEmail: true,
        contactPhone: true,
        employmentStatus: true,
        preferredTypes: true,
        preferredDistricts: true,
        remotePreference: true,
        availabilityDate: true,
        salaryExpectMinor: true,
        salaryCurrency: true,
        salaryPeriod: true,
        salaryExpectPublic: true,
        skills: { select: { id: true, name: true }, orderBy: { name: 'asc' } },
        education: { select: { id: true, institution: true, level: true, fieldOfStudy: true, startYear: true, endYear: true, current: true }, orderBy: { startYear: 'desc' } },
        experience: { select: { id: true, title: true, company: true, district: true, startDate: true, endDate: true, current: true, description: true }, orderBy: { startDate: 'desc' } },
        certifications: { select: { id: true, name: true, issuer: true, issuedYear: true }, orderBy: { issuedYear: 'desc' } },
        languages: { select: { id: true, name: true, proficiency: true }, orderBy: { name: 'asc' } },
        workCategories: { select: { jobCategory: { select: { id: true, name: true, slug: true } } }, orderBy: { jobCategory: { name: 'asc' } } },
      },
    });
    if (!p) return null;
    const { salaryExpectPublic, salaryExpectMinor, salaryCurrency, salaryPeriod, ...rest } = p;
    return {
      ...rest,
      salaryExpectMinor: salaryExpectPublic && salaryExpectMinor != null ? Number(salaryExpectMinor) : null,
      salaryCurrency: salaryExpectPublic ? salaryCurrency : null,
      salaryPeriod: salaryExpectPublic ? salaryPeriod : null,
    };
  }

  /**
   * Replace the seeker's whole set of work categories. Only VISIBLE JobCategory
   * rows are accepted, so a hidden or unknown id is refused as a whole and the
   * previous set is kept. Self-declared: this records what the person says they
   * will do, and claims nothing about a licence or BML checking it.
   */
  async setWorkCategories(userId: string, dto: JobSeekerWorkCategoriesInput) {
    const profile = await this.requireProfile(userId);
    const ids = [...new Set(dto.categoryIds)];
    if (ids.length) {
      const visible = await this.prisma.jobCategory.count({ where: { id: { in: ids }, isVisible: true } });
      if (visible !== ids.length) throw new BadRequestException('One of those work categories is not available.');
    }
    await this.prisma.$transaction(async (tx) => {
      await tx.jobSeekerWorkCategory.deleteMany({ where: { profileId: profile.id } });
      if (ids.length) await tx.jobSeekerWorkCategory.createMany({ data: ids.map((jobCategoryId) => ({ profileId: profile.id, jobCategoryId })) });
    });
    return this.getOwn(userId);
  }

  // ---- child collections ----
  async addSkill(userId: string, dto: JobSeekerSkillInput) {
    const p = await this.requireProfile(userId);
    try {
      await this.prisma.jobSeekerSkill.create({ data: { profileId: p.id, name: dto.name } });
    } catch (e) {
      if (!(e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002')) throw e;
    }
    return this.getOwn(userId);
  }
  async removeChild(userId: string, kind: 'skill' | 'education' | 'experience' | 'certification' | 'language', id: string) {
    const p = await this.requireProfile(userId);
    const models = {
      skill: this.prisma.jobSeekerSkill,
      education: this.prisma.jobSeekerEducation,
      experience: this.prisma.jobSeekerExperience,
      certification: this.prisma.jobSeekerCertification,
      language: this.prisma.jobSeekerLanguage,
    } as const;
    await (models[kind] as { deleteMany: (a: unknown) => Promise<unknown> }).deleteMany({ where: { id, profileId: p.id } });
    return this.getOwn(userId);
  }
  async addEducation(userId: string, dto: JobSeekerEducationInput) {
    const p = await this.requireProfile(userId);
    await this.prisma.jobSeekerEducation.create({ data: { profileId: p.id, institution: dto.institution, level: dto.level ?? null, fieldOfStudy: dto.fieldOfStudy ?? null, startYear: dto.startYear ?? null, endYear: dto.endYear ?? null, current: dto.current ?? false } });
    return this.getOwn(userId);
  }
  async addExperience(userId: string, dto: JobSeekerExperienceInput) {
    const p = await this.requireProfile(userId);
    await this.prisma.jobSeekerExperience.create({ data: { profileId: p.id, title: dto.title, company: dto.company, district: dto.district ?? null, startDate: dto.startDate ?? null, endDate: dto.endDate ?? null, current: dto.current ?? false, description: dto.description ?? null } });
    return this.getOwn(userId);
  }
  async addCertification(userId: string, dto: JobSeekerCertificationInput) {
    const p = await this.requireProfile(userId);
    await this.prisma.jobSeekerCertification.create({ data: { profileId: p.id, name: dto.name, issuer: dto.issuer ?? null, issuedYear: dto.issuedYear ?? null } });
    return this.getOwn(userId);
  }
  async addLanguage(userId: string, dto: JobSeekerLanguageInput) {
    const p = await this.requireProfile(userId);
    try {
      await this.prisma.jobSeekerLanguage.create({ data: { profileId: p.id, name: dto.name, proficiency: dto.proficiency ?? null } });
    } catch (e) {
      if (!(e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002')) throw e;
    }
    return this.getOwn(userId);
  }

  // ---- résumés (PRIVATE R2) ----
  /** Server-side résumé upload (browser → API → private storage). PDF/DOCX only. */
  async uploadResume(userId: string, buffer: Buffer | undefined, fileName?: string) {
    await this.requireProfile(userId);
    return this.ingest.resume(buffer, STORAGE_PREFIX.jobSeekerResume(userId), 'private', { fileName });
  }

  /** @deprecated Prefer {@link uploadResume} — the browser PUT is cross-origin and fails as "Load failed". */
  async presignResume(userId: string, fileName: string, contentType: string) {
    await this.requireProfile(userId);
    if (!isAllowedResumeMime(contentType)) throw new BadRequestException('Upload a PDF or DOCX file.');
    const key = this.storage.buildKey(STORAGE_PREFIX.jobSeekerResume(userId), fileName);
    return this.storage.presignUpload(key, contentType, 'private');
  }

  async confirmResume(userId: string, dto: ResumeConfirmInput) {
    const p = await this.requireProfile(userId);
    this.storage.assertKeyInNamespace(dto.storageKey, STORAGE_PREFIX.jobSeekerResume(userId));
    const meta = await this.storage.headObject(dto.storageKey, 'private');
    if (!meta) throw new BadRequestException('The uploaded file could not be found in storage.');
    if (!isAllowedResumeMime(meta.contentType)) throw new BadRequestException('Upload a PDF or DOCX file.');
    if (meta.sizeBytes <= 0 || meta.sizeBytes > MAX_RESUME_BYTES) throw new BadRequestException('The file exceeds the maximum allowed size.');
    // MDF-1827 (round 3): the explicit 15000ms timeout below exists because the FOR
    // UPDATE lock inside serializes every concurrent confirm of the SAME seeker's
    // résumés — by design, that is what makes the cap atomic. Under a genuine 20-way
    // burst (this method's own race test) that serializes 20 queued critical sections
    // through ONE row, and Prisma's default 5000ms interactive-transaction timeout can
    // expire on whichever caller is last in the queue once the Postgres this runs
    // against is under real load — observed on CI (not inferred): "Transaction
    // already closed...timeout for this transaction was 5000ms" at this exact
    // lock/count. Reproduced locally by adding a brief artificial delay after the lock
    // (20 × 300ms > 5000ms) — same error, same two lines; 15000ms resolved it without
    // changing the guard's behaviour.
    await this.prisma.$transaction(async (tx) => {
      // MDF-1827: lock the parent profile row before the count cap — a cap has no marker
      // to claim and no unique constraint behind it, so without this two concurrent
      // uploads both read the same pre-lock count and both create past the cap.
      await tx.$queryRaw`SELECT id FROM job_seeker_profiles WHERE id = ${p.id} FOR UPDATE`;
      const count = await tx.jobSeekerResume.count({ where: { profileId: p.id } });
      if (count >= MAX_RESUMES_PER_SEEKER) throw new BadRequestException(`At most ${MAX_RESUMES_PER_SEEKER} résumés.`);
      await tx.jobSeekerResume.create({
        data: { profileId: p.id, label: dto.label, storageKey: dto.storageKey, mimeType: meta.contentType, fileSizeBytes: meta.sizeBytes, isPrimary: count === 0 },
      });
    }, { timeout: 15000 });
    return this.getOwn(userId);
  }

  async setPrimaryResume(userId: string, resumeId: string) {
    const p = await this.requireProfile(userId);
    const r = await this.prisma.jobSeekerResume.findFirst({ where: { id: resumeId, profileId: p.id } });
    if (!r) throw new NotFoundException('Résumé not found.');
    await this.prisma.$transaction([
      this.prisma.jobSeekerResume.updateMany({ where: { profileId: p.id }, data: { isPrimary: false } }),
      this.prisma.jobSeekerResume.update({ where: { id: resumeId }, data: { isPrimary: true } }),
    ]);
    return this.getOwn(userId);
  }

  async deleteResume(userId: string, resumeId: string) {
    const p = await this.requireProfile(userId);
    await this.prisma.jobSeekerResume.deleteMany({ where: { id: resumeId, profileId: p.id } });
    return this.getOwn(userId);
  }

  /** A signed download URL for the OWNER's own résumé. */
  async ownResumeUrl(userId: string, resumeId: string) {
    const p = await this.requireProfile(userId);
    const r = await this.prisma.jobSeekerResume.findFirst({ where: { id: resumeId, profileId: p.id } });
    if (!r) throw new NotFoundException('Résumé not found.');
    return { url: (await this.storage.presignDownload(r.storageKey, 'private')).url };
  }

  private async serializeResumes(resumes: Array<{ id: string; label: string; mimeType: string; fileSizeBytes: number; isPrimary: boolean; scanStatus: string; createdAt: Date }>) {
    return resumes.map((r) => ({ id: r.id, label: r.label, mimeType: r.mimeType, fileSizeBytes: r.fileSizeBytes, isPrimary: r.isPrimary, scanStatus: r.scanStatus, createdAt: r.createdAt, downloadUrl: `/jobs/seeker/resumes/${r.id}/url` }));
  }
}
