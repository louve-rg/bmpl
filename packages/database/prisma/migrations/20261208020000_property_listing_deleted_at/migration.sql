-- Additive and nullable: existing rows are untouched.
ALTER TABLE "property_listings" ADD COLUMN "deletedAt" TIMESTAMP(3);
