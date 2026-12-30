-- MDF-1837: the sender can send or resend the recipient's verification
-- instructions.
--
-- The timestamp is the per-shipment resend cooldown. The request throttle is
-- per caller IP and cannot stop one parcel's recipient being emailed
-- repeatedly; a column claimed by a conditional update can, including when two
-- requests arrive together. It is kept apart from the recipient's own
-- *CodeRevealRequestedAt columns so neither party can block the other.
--
-- Additive only: nullable column, new enum value. No existing row changes.
ALTER TABLE "shipments" ADD COLUMN "recipientInstructionsSentAt" TIMESTAMP(3);
ALTER TYPE "AuditAction" ADD VALUE IF NOT EXISTS 'SHIPMENT_RECIPIENT_INSTRUCTIONS_SENT';
