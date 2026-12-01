-- MDF-718 (TERM-UNLOCK-REQ): a terminal company's own MANAGER asking an admin
-- to unlock a locked collection is a new, audited event, distinct from the
-- unlock itself (SHIPMENT_LEG_EXCEPTION_RESOLVED, still logistics.operate
-- admin-only). Additive only: a new enum value, no column changes, nothing
-- rewritten. Idempotent so a re-run is safe (packages/database/CLAUDE.md §2).
ALTER TYPE "AuditAction" ADD VALUE IF NOT EXISTS 'SHIPMENT_COLLECTION_UNLOCK_REQUESTED';
