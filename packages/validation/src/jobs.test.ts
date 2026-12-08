import { describe, expect, it } from 'vitest';
import { createJobSchema, jobCategoryIdSchema } from './jobs';

const BASE_JOB = {
  title: 'Accounting clerk',
  employmentType: 'FULL_TIME',
  description: 'A'.repeat(20),
};

describe('jobCategoryIdSchema', () => {
  it('accepts the real jobcat_<slug> shape every seeded JobCategory row uses', () => {
    expect(jobCategoryIdSchema.safeParse('jobcat_accounting-finance').success).toBe(true);
    expect(jobCategoryIdSchema.safeParse('jobcat_administration-office-support').success).toBe(true);
    expect(jobCategoryIdSchema.safeParse('jobcat_other').success).toBe(true);
  });

  it('still accepts a cuid/cuid2, for any future Prisma-driven row', () => {
    expect(jobCategoryIdSchema.safeParse('cm2abc123def456ghi789jkl0').success).toBe(true); // cuid2 shape
    expect(jobCategoryIdSchema.safeParse('ckk3n9n9c0000qzrmn831i7rn').success).toBe(true); // cuid shape
  });

  it('rejects an empty string', () => {
    expect(jobCategoryIdSchema.safeParse('').success).toBe(false);
  });

  it('rejects a random word with no prefix', () => {
    expect(jobCategoryIdSchema.safeParse('accounting-finance').success).toBe(false);
    expect(jobCategoryIdSchema.safeParse('not-an-id').success).toBe(false);
  });

  it('rejects an id shaped for a different entity', () => {
    // marketplace Category's own non-cuid seed shape (PR #500) - a different
    // table's id must not pass as a job category id.
    expect(jobCategoryIdSchema.safeParse('cat_phones-tablets').success).toBe(false);
    expect(jobCategoryIdSchema.safeParse('jobcat_').success).toBe(false); // prefix, empty slug
  });

  it('rejects malformed slugs after the prefix', () => {
    expect(jobCategoryIdSchema.safeParse('jobcat_Accounting-Finance').success).toBe(false); // uppercase
    expect(jobCategoryIdSchema.safeParse('jobcat_-leading-hyphen').success).toBe(false);
    expect(jobCategoryIdSchema.safeParse('jobcat_trailing-hyphen-').success).toBe(false);
    expect(jobCategoryIdSchema.safeParse('jobcat_double--hyphen').success).toBe(false);
    expect(jobCategoryIdSchema.safeParse('jobcat_has space').success).toBe(false);
  });

  it('rejects an injection attempt', () => {
    expect(jobCategoryIdSchema.safeParse("jobcat_accounting'; DROP TABLE job_categories;--").success).toBe(false);
    expect(jobCategoryIdSchema.safeParse('jobcat_<script>alert(1)</script>').success).toBe(false);
  });
});

describe('createJobSchema.jobCategoryId', () => {
  it('accepts a real seeded jobcat_* category id on an otherwise-valid job', () => {
    const result = createJobSchema.safeParse({ ...BASE_JOB, jobCategoryId: 'jobcat_accounting-finance' });
    expect(result.success).toBe(true);
  });

  it('allows the field to be omitted or null', () => {
    expect(createJobSchema.safeParse({ ...BASE_JOB }).success).toBe(true);
    expect(createJobSchema.safeParse({ ...BASE_JOB, jobCategoryId: null }).success).toBe(true);
  });

  it('rejects a bogus category id on an otherwise-valid job', () => {
    const result = createJobSchema.safeParse({ ...BASE_JOB, jobCategoryId: 'not-a-real-id' });
    expect(result.success).toBe(false);
  });
});
