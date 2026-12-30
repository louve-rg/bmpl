-- MDF-1827 (round 4): confirmImage()'s cap (MAX_PROPERTY_IMAGES) was enforced
-- by a `SELECT ... FOR UPDATE` row lock on property_listings plus a COUNT
-- inside an interactive transaction — the same shape, and the same failure,
-- as JobSeekerProfile.resumeCount's own migration (see that migration's
-- comment for the measured CI evidence: a genuine 20-way burst failed almost
-- instantly, not at any transaction deadline).
--
-- This column replaces the lock+count with the same lock-free compare-and-
-- swap shape jobs.service.ts#submit() and the resumeCount rewrite already
-- use: a plain `UPDATE ... WHERE imageCount < MAX` claims a slot by
-- incrementing this counter, with no interactive transaction and no row lock
-- at all. See PropertiesService.confirmImage (the claim, and its
-- compensating decrement on a failed status transition or image create).
--
-- Purely additive: a new NOT NULL column with a default, backfilled in the
-- same statement so no row is ever null. The backfill sets it to each
-- listing's ACTUAL current image count (not 0, not MAX_PROPERTY_IMAGES) —
-- too low would silently raise the cap for every listing that already holds
-- images, too high would silently lock out an owner still under the cap. No
-- concurrent writer to this table exists while a migration is applying.
ALTER TABLE "property_listings" ADD COLUMN "imageCount" INTEGER NOT NULL DEFAULT 0;

UPDATE "property_listings" p
SET "imageCount" = COALESCE((SELECT count(*)::int FROM "property_images" i WHERE i."listingId" = p.id), 0);
