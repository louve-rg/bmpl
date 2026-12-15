import { Body, Controller, Delete, Get, Param, Post, Put, Req } from '@nestjs/common';
import type { Request } from 'express';
import {
  imagePresignSchema,
  jobReportSchema,
  jobSeekerCertificationSchema,
  jobSeekerEducationSchema,
  jobSeekerExperienceSchema,
  jobSeekerLanguageSchema,
  jobSeekerSkillSchema,
  jobSeekerWorkCategoriesSchema,
  resumeConfirmSchema,
  submitApplicationSchema,
  upsertJobSeekerProfileSchema,
  type ImagePresignInput,
  type JobReportInput,
  type JobSeekerWorkCategoriesInput,
  type SubmitApplicationInput,
  type UpsertJobSeekerProfileInput,
} from '@bmpl/validation';
import { ZodBody } from '../common/zod-validation.pipe';
import { rawBody, uploadFileName } from '../common/raw-upload';
import { CurrentUser, Roles } from '../common/decorators';
import { StrictThrottle } from '../throttling/throttle.decorators';
import type { AuthContext } from '../common/auth-context';
import { JobSeekerService } from './job-seeker.service';
import { JobDiscoveryService } from './job-discovery.service';
import { ApplicationsService } from './applications.service';
import { JobReportsService } from './job-reports.service';

/** Job-seeker surface: profile, résumés, saved/viewed jobs, and applications. */
// CUSTOMER here means any signed-in account, not "the customer-shaped role": CUSTOMER
// is granted APPROVED in the same transaction as account creation and no code path
// ever revokes it, so every account already satisfies this — it is deliberately not
// a narrower gate than "signed in." Each handler's own userId scoping is the real check.
// JOB_SEEKER is also accepted (MDF-3): an admin suspending CUSTOMER is a marketplace
// sanction, not a ban from everything — full user suspension is the ban-from-everything
// tool — so looking for work must survive it for anyone who already holds an approved
// JOB_SEEKER role.
@Roles('CUSTOMER', 'JOB_SEEKER')
@Controller('job-seeker')
export class JobSeekerController {
  constructor(
    private readonly seeker: JobSeekerService,
    private readonly discovery: JobDiscoveryService,
    private readonly applications: ApplicationsService,
    private readonly reports: JobReportsService,
  ) {}

  private actor(u: AuthContext) {
    return { userId: u.userId, status: u.status };
  }

  // ---- profile ----
  @Get('profile')
  profile(@CurrentUser() u: AuthContext) {
    return this.seeker.getOwn(u.userId);
  }
  @Put('profile')
  upsert(@CurrentUser() u: AuthContext, @Body(ZodBody(upsertJobSeekerProfileSchema)) b: UpsertJobSeekerProfileInput) {
    return this.seeker.upsertProfile(this.actor(u), b);
  }

  @Put('profile/work-categories')
  setWorkCategories(@CurrentUser() u: AuthContext, @Body(ZodBody(jobSeekerWorkCategoriesSchema)) b: JobSeekerWorkCategoriesInput) {
    return this.seeker.setWorkCategories(u.userId, b);
  }

  // ---- child collections ----
  @Post('skills')
  addSkill(@CurrentUser() u: AuthContext, @Body(ZodBody(jobSeekerSkillSchema)) b: { name: string }) {
    return this.seeker.addSkill(u.userId, b);
  }
  @Post('education')
  addEducation(@CurrentUser() u: AuthContext, @Body(ZodBody(jobSeekerEducationSchema)) b: never) {
    return this.seeker.addEducation(u.userId, b);
  }
  @Post('experience')
  addExperience(@CurrentUser() u: AuthContext, @Body(ZodBody(jobSeekerExperienceSchema)) b: never) {
    return this.seeker.addExperience(u.userId, b);
  }
  @Post('certifications')
  addCertification(@CurrentUser() u: AuthContext, @Body(ZodBody(jobSeekerCertificationSchema)) b: never) {
    return this.seeker.addCertification(u.userId, b);
  }
  @Post('languages')
  addLanguage(@CurrentUser() u: AuthContext, @Body(ZodBody(jobSeekerLanguageSchema)) b: never) {
    return this.seeker.addLanguage(u.userId, b);
  }

  // ---- résumés (private) ----
  /** Server-side résumé upload: raw bytes in, storage key out. */
  @StrictThrottle()
  @Post('resumes/upload')
  uploadResume(@CurrentUser() u: AuthContext, @Req() req: Request) {
    return this.seeker.uploadResume(u.userId, rawBody(req), uploadFileName(req));
  }

  @StrictThrottle()
  @Post('resumes/presign')
  presignResume(@CurrentUser() u: AuthContext, @Body(ZodBody(imagePresignSchema)) b: ImagePresignInput) {
    return this.seeker.presignResume(u.userId, b.fileName, b.contentType);
  }
  @Post('resumes')
  confirmResume(@CurrentUser() u: AuthContext, @Body(ZodBody(resumeConfirmSchema)) b: never) {
    return this.seeker.confirmResume(u.userId, b);
  }
  @Post('resumes/:id/primary')
  primaryResume(@CurrentUser() u: AuthContext, @Param('id') id: string) {
    return this.seeker.setPrimaryResume(u.userId, id);
  }
  @Delete('resumes/:id')
  deleteResume(@CurrentUser() u: AuthContext, @Param('id') id: string) {
    return this.seeker.deleteResume(u.userId, id);
  }
  @Get('resumes/:id/url')
  resumeUrl(@CurrentUser() u: AuthContext, @Param('id') id: string) {
    return this.seeker.ownResumeUrl(u.userId, id);
  }

  // ---- saved + recently viewed jobs ----
  @Get('saved')
  listSaved(@CurrentUser() u: AuthContext) {
    return this.discovery.listSaved(u.userId);
  }
  @Get('saved/ids')
  savedIds(@CurrentUser() u: AuthContext) {
    return this.discovery.savedIds(u.userId);
  }
  @Post('saved/:jobId')
  save(@CurrentUser() u: AuthContext, @Param('jobId') jobId: string) {
    return this.discovery.save(u.userId, jobId);
  }
  @Delete('saved/:jobId')
  unsave(@CurrentUser() u: AuthContext, @Param('jobId') jobId: string) {
    return this.discovery.unsave(u.userId, jobId);
  }
  @Get('recently-viewed')
  recentlyViewed(@CurrentUser() u: AuthContext) {
    return this.discovery.listRecentlyViewed(u.userId);
  }
  @Post('recently-viewed/:jobId')
  recordView(@CurrentUser() u: AuthContext, @Param('jobId') jobId: string) {
    return this.discovery.recordView(u.userId, jobId);
  }

  // ---- applications ----
  @StrictThrottle()
  @Post('applications')
  apply(@CurrentUser() u: AuthContext, @Body(ZodBody(submitApplicationSchema)) b: SubmitApplicationInput) {
    return this.applications.submit(this.actor(u), b);
  }
  @Get('applications')
  myApplications(@CurrentUser() u: AuthContext) {
    return this.applications.listMine(u.userId);
  }
  @Get('applications/:id')
  myApplication(@CurrentUser() u: AuthContext, @Param('id') id: string) {
    return this.applications.getMine(u.userId, id);
  }
  @Post('applications/:id/withdraw')
  withdraw(@CurrentUser() u: AuthContext, @Param('id') id: string) {
    return this.applications.withdraw(this.actor(u), id);
  }
  @Post('applications/:id/conversation')
  openConversation(@CurrentUser() u: AuthContext, @Param('id') id: string) {
    return this.applications.openConversation(this.actor(u), id);
  }

  // ---- report a job ----
  @Post('report/:jobId')
  report(@CurrentUser() u: AuthContext, @Param('jobId') jobId: string, @Body(ZodBody(jobReportSchema)) b: JobReportInput) {
    return this.reports.report({ userId: u.userId }, jobId, b);
  }
  // Declared AFTER the literal-prefix deletes (resumes/:id, saved/:jobId): Express matches in declaration order and
  // this catch-all would otherwise swallow them.
  @Delete(':kind/:id')
  removeChild(@CurrentUser() u: AuthContext, @Param('kind') kind: string, @Param('id') id: string) {
    const map: Record<string, 'skill' | 'education' | 'experience' | 'certification' | 'language'> = { skills: 'skill', education: 'education', experience: 'experience', certifications: 'certification', languages: 'language' };
    return this.seeker.removeChild(u.userId, map[kind] ?? 'skill', id);
  }
}
