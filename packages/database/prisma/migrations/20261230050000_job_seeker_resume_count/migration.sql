-- MDF-1827 (round 4): confirmResume()'s cap (MAX_RESUMES_PER_SEEKER) was
-- enforced by a `SELECT ... FOR UPDATE` row lock on job_seeker_profiles plus
-- a COUNT inside an interactive transaction. A genuine 20-way concurrent
-- burst produced "Transaction not found. Transaction ID is invalid..."
-- errors with the failing test's OWN reported duration at 86ms against a
-- 15000ms transaction budget -- not a deadline expiring late, something
-- failing almost immediately once ~20 interactive transactions open
-- concurrently against one row. Three rounds were spent widening that
-- deadline (5000ms -> 15000ms) before this was measured; none of them could
-- have worked, because the deadline was never the thing being hit.
--
-- This column replaces the lock+count with the same lock-free compare-and-
-- swap shape jobs.service.ts#submit() already uses elsewhere in this same
-- module: a plain `UPDATE ... WHERE resumeCount < MAX` claims a slot by
-- incrementing this counter, with no interactive transaction and no row
-- lock at all -- Postgres's own per-row atomicity on a single UPDATE is the
-- entire guarantee, the same guarantee FOR UPDATE was providing, with none
-- of its convoy behaviour under concurrency. See
-- JobSeekerService.confirmResume (the claim) and its compensating decrement
-- on a failed create, in the same change that adds this column.
--
-- Purely additive: a new NOT NULL column with a default, backfilled in the
-- same statement so no row is ever null. The backfill sets it to each
-- profile's ACTUAL current résumé count (not 0, not MAX_RESUMES_PER_SEEKER)
-- -- a wrong backfill here is not cosmetic: too low silently raises the cap
-- for every profile that already holds résumés (the first legitimate upload
-- after this ships would be undercounted and let through a 6th), too high
-- silently locks out a seeker who is correctly still under the cap. The
-- subquery (count of job_seeker_resumes rows per profileId) is run once,
-- synchronously, as part of this single ALTER+UPDATE+ALTER sequence, before
-- any application code can observe or race against it -- there is no
-- concurrent writer to this table while a migration is applying.
ALTER TABLE "job_seeker_profiles" ADD COLUMN "resumeCount" INTEGER NOT NULL DEFAULT 0;

UPDATE "job_seeker_profiles" p
SET "resumeCount" = COALESCE((SELECT count(*)::int FROM "job_seeker_resumes" r WHERE r."profileId" = p.id), 0);
