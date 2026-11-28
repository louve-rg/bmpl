-- Server-enforced real-money activation control. Additive; the table starts
-- EMPTY, and an absent row is read as "real money disabled" (fail closed).
-- No row is inserted here: nothing is switched on or off by this migration.
CREATE TABLE "FinancialActivation" (
    "id" TEXT NOT NULL DEFAULT 'singleton',
    "realMoneyEnabled" BOOLEAN NOT NULL DEFAULT false,
    "reason" TEXT,
    "updatedById" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "FinancialActivation_pkey" PRIMARY KEY ("id")
);
