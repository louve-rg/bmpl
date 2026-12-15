-- Three money-bearing shipping rows that had no currency of their own
-- (MDF-1758).
--
-- Decided by Michael under delegated engineering authority (see
-- hive/decisions.md, 2026-12-15, not an owner ruling), not invented here:
-- every other money-bearing table in this schema already
-- carries a Currency column beside its own amount — Order.currency,
-- VendorOrder.currency, Payment.currency, and so on, all
-- Currency @default(BZD). These three were the exceptions, each for a
-- different reason:
--
--   shipments.currency        — quotedTotalMinor's own currency. A directly
--     booked parcel has no vendor order (vendorOrderId is OPTIONAL), unlike
--     OrderDelivery.feeMinor, which MDF-1757 surfaced one hop through a
--     REQUIRED vendorOrderId relation to VendorOrder.currency. No such hop
--     exists here.
--   shipment_legs.currency    — priceMinor's own currency. Inherits the same
--     dead end as its parent shipment.
--   delivery_rates.currency   — feeMinor's own currency. The card that
--     scoped this migration named DeliveryZone, but the fee itself lives on
--     DeliveryRate (zoneId -> DeliveryZone is a 1:1 parent with no money
--     column of its own) — the currency is added beside the amount it
--     describes, same rule as every other table here.
--
-- BZD @default is not a policy invented in this migration: it is what the
-- schema already assumes everywhere, made explicit so a second currency can
-- ever be priced for shipping. No exchange rate is introduced or implied —
-- adding one is the product owner's decision, not this migration's.
--
-- Additive only: a new nullable-by-default (DEFAULT 'BZD', so effectively
-- NOT NULL with no backfill needed) column on three existing, already
-- populated tables. No existing column, index or constraint is touched.

ALTER TABLE "shipments" ADD COLUMN "currency" "Currency" NOT NULL DEFAULT 'BZD';
ALTER TABLE "shipment_legs" ADD COLUMN "currency" "Currency" NOT NULL DEFAULT 'BZD';
ALTER TABLE "delivery_rates" ADD COLUMN "currency" "Currency" NOT NULL DEFAULT 'BZD';
