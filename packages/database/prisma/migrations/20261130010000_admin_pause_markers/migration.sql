-- ROLE-AUTHZ round 2: an admin pause/disable must not be liftable by the owner. Additive, defaults false.
ALTER TABLE "promotions" ADD COLUMN "pausedByAdmin" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "coupons" ADD COLUMN "disabledByAdmin" BOOLEAN NOT NULL DEFAULT false;
