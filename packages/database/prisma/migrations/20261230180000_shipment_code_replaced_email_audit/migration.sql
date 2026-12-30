-- MDF-1886: record the outcome of the "your code was replaced" email. Additive.
ALTER TYPE "AuditAction" ADD VALUE IF NOT EXISTS 'SHIPMENT_CODE_REPLACED_EMAIL_SENT';
