-- MDF-1199: WalletTransaction.isTest has no database default. Every writer must decide which world a row belongs to;
-- a forgotten flag is now an insert error instead of a row indistinguishable from real money.
-- Metadata-only: no rows rewritten, no values changed. Reverse with: ALTER COLUMN "isTest" SET DEFAULT false.
ALTER TABLE "wallet_transactions" ALTER COLUMN "isTest" DROP DEFAULT;
