-- MDF-1177: terminal staff could mark a LINE_HAUL leg DEPARTED before its
-- assigned carrier accepted it (or after the carrier rejected it), moving
-- custody HUB -> CARRIER to a party that never acknowledged the handover.
-- Michael's ruling: the terminal door refuses this outright; the admin door
-- keeps the capability (phone-arranged departures are ordinary operational
-- work, per MDF-560) but now requires a reason, recorded with this action.
--
-- ADD ONLY: nothing in this migration references the new value — Postgres
-- refuses a transaction that both adds an enum member and uses it (see
-- packages/database/CLAUDE.md §2). The code that writes this value ships in
-- the same PR but runs only after this migration has committed.
--
-- ROLLBACK: cannot remove an enum value Postgres has ever stored a row
-- against (see packages/database/CLAUDE.md §2) — not reversible by a
-- migration, same as every other AuditAction addition.

ALTER TYPE "AuditAction" ADD VALUE IF NOT EXISTS 'SHIPMENT_LEG_DEPARTED_WITHOUT_CARRIER_ACCEPTANCE';
