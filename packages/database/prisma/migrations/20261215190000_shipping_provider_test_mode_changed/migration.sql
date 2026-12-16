-- MDF-758: a ShippingProviderProfile's isTest is derived from the creating
-- account at signup (upsertProfile, BMPL-161) and then frozen — unlike its
-- PassengerProviderProfile sibling, nothing in apps/api/src ever revisited
-- the flag after that first save. Passenger already has the admin repair
-- door (PATCH providers/:id/test-mode, PASSENGER_PROVIDER_TEST_MODE_CHANGED);
-- this closes the same gap for shipping's carrier organizations, using the
-- shipped pattern rather than inventing a new one.
--
-- ADD ONLY: nothing in this migration references the new value — Postgres
-- refuses a transaction that both adds an enum member and uses it (see
-- packages/database/CLAUDE.md §2). The code that writes this value ships in
-- the same PR but runs only after this migration has committed.
--
-- ROLLBACK: cannot remove an enum value Postgres has ever stored a row
-- against (see packages/database/CLAUDE.md §2) — not reversible by a
-- migration, same as every other AuditAction addition.

ALTER TYPE "AuditAction" ADD VALUE IF NOT EXISTS 'SHIPPING_PROVIDER_TEST_MODE_CHANGED';
