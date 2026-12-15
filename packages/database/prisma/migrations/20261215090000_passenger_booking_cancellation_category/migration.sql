-- MDF-1752: PassengerBooking.cancellationReason is free text, and it is
-- written by whichever party cancels -- a rider, a fleet operator or an
-- admin -- but every rider-facing read of their own booking (GET
-- /passenger/bookings, the create/cancel responses) serialized it verbatim.
-- Staff operational wording ("do not rebook this vehicle until inspected")
-- was therefore reaching a rider exactly as a staff member wrote it.
--
-- This is the owner's standing rule for an identical cancellation-reason
-- column (passenger transport's own rider-vs-staff pairing decided
-- 2026-12-15, hive/decisions.md): a fixed category is what a rider is
-- shown; the free text stays readable by staff only. A rider is entitled to
-- know why their trip was cancelled, so a blanket hide (telling them
-- nothing) was rejected in favour of a safe, fixed vocabulary.
--
-- Additive only (packages/database/CLAUDE.md sec 1): one new enum, one new
-- nullable column. No existing row changes, no existing column is touched,
-- and cancellationReason itself is untouched and still written exactly as
-- before -- it simply stops being serialized to a rider (apps/api, same PR).
CREATE TYPE "PassengerCancellationCategory" AS ENUM ('RIDER_CHANGED_PLANS', 'OPERATOR_UNABLE_TO_FULFIL', 'SCHEDULE_CHANGE', 'POLICY_OR_ELIGIBILITY', 'OTHER');

ALTER TABLE "passenger_bookings" ADD COLUMN "cancellationCategory" "PassengerCancellationCategory";
