-- MDF-9 (WS4 ruling, owner directive 2026-11-28): a PENDING fleet
-- invitation/join-request that nobody ever answers sat forever — no
-- expiry existed anywhere on PassengerFleetAffiliation. Not a consent
-- hole (QA already confirmed consent itself works correctly); it is
-- product staleness, and the owner's own ruling is explicit: "no money
-- and no legal weight ... expire them on the same pattern as the other
-- invite flows."
--
-- The only other model in this schema with a concrete unanswered-ask TTL
-- is TerminalCompanyInvite (terminal.service.ts's INVITE_TTL_MS, 7 days),
-- so that is the number mirrored here rather than invented fresh — there
-- is no other "the other invite flows" precedent with a duration attached
-- to copy instead.
--
-- What changes:
--   1. "EXPIRED" added to PassengerAffiliationStatus (additive, idempotent).
--   2. "expiresAt" added, nullable (loosening only).
--   3. Existing PENDING rows are backfilled to createdAt + 7 days, so
--      already-stuck rows actually become expirable too — the whole
--      reason this card exists is that rows already in this state today.
--      Scoped strictly to status = 'PENDING' AND "expiresAt" IS NULL; no
--      other row is touched, nothing is deleted, nothing narrows.
--
-- What does NOT change: new rows past this migration always get expiresAt
-- set explicitly by the service (createAsk) — the backfill only exists for
-- rows that predate this column.

ALTER TYPE "PassengerAffiliationStatus" ADD VALUE IF NOT EXISTS 'EXPIRED';

ALTER TABLE "passenger_fleet_affiliations" ADD COLUMN "expiresAt" TIMESTAMP(3);

UPDATE "passenger_fleet_affiliations"
SET "expiresAt" = "createdAt" + INTERVAL '7 days'
WHERE "status" = 'PENDING' AND "expiresAt" IS NULL;
