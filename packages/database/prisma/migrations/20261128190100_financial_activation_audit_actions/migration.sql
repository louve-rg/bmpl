-- Audit vocabulary for the financial activation control: a refused real-money
-- posting, and a change of the activation state. Additive and idempotent.
ALTER TYPE "AuditAction" ADD VALUE IF NOT EXISTS 'WALLET_MONEY_MOVEMENT_REFUSED';
ALTER TYPE "AuditAction" ADD VALUE IF NOT EXISTS 'FINANCIAL_ACTIVATION_CHANGED';
