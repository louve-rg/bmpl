-- BMPL-148: EmployerProfile (Belize Connect / jobs) had no `isTest` boundary at
-- all, unlike every other profile that participates in a public surface
-- (VendorProfile, DriverProfile) -- a seeded/rehearsal employer was
-- indistinguishable from a real one on the public company directory, a
-- company page, and public job search/detail, with no way to flag it or to
-- remove it afterward.
--
-- Additive only: one new nullable-free column with a safe default (every
-- existing row reads as "not a test employer", which is correct -- nothing
-- in this schema has ever been able to set it until now, so no row could
-- legitimately be test data), and two new AuditAction values for the two new
-- admin actions (set test-mode, delete). No existing column, table or row is
-- touched.
ALTER TABLE "employer_profiles" ADD COLUMN "isTest" BOOLEAN NOT NULL DEFAULT false;

ALTER TYPE "AuditAction" ADD VALUE IF NOT EXISTS 'EMPLOYER_TEST_MODE_CHANGED';
ALTER TYPE "AuditAction" ADD VALUE IF NOT EXISTS 'EMPLOYER_PROFILE_DELETED';
