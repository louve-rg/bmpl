-- MDF-1875: audit actions for removing a linked recipient from a shipment.
-- Additive only; nothing in this migration uses the new values.
ALTER TYPE "AuditAction" ADD VALUE IF NOT EXISTS 'SHIPMENT_RECIPIENT_UNLINKED';
ALTER TYPE "AuditAction" ADD VALUE IF NOT EXISTS 'SHIPMENT_RECIPIENT_INSTRUCTION_SENT';
