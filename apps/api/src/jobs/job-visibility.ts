import { Prisma } from '@bmpl/database';

export interface VisibleJobWhereOptions {
  /** `publicDetail` alone also admits a CLOSED listing — a page that was public must
   * still say so once it is over. Every other path leaves this off. */
  includeClosed?: boolean;
}

/**
 * The one authorization rule for "is this job publicly reachable" (JOBS-VISIBILITY-PREDICATE):
 * a PUBLISHED (or, where explicitly admitted, CLOSED) listing of an employer that is both
 * APPROVED and not a simulation account (BMPL-148). Every path that resolves a job to a job
 * seeker or guest — search, detail, save/recently-viewed, and application submission — composes
 * this one fragment instead of restating it, so a future condition added here reaches every
 * caller instead of needing to be added by memory in four places (and silently not being).
 */
export function visibleJobWhere(opts: VisibleJobWhereOptions = {}): Prisma.JobListingWhereInput {
  return {
    status: opts.includeClosed ? { in: ['PUBLISHED', 'CLOSED'] } : 'PUBLISHED',
    employerProfile: { approvalStatus: 'APPROVED', isTest: false },
  };
}
