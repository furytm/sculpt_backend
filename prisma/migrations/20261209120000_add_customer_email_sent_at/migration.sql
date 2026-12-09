-- Customer confirmation emails: when each purchase's confirmation email
-- was claimed for sending, so callbacks, webhooks and retries send it once.

-- AlterTable
ALTER TABLE "MembershipPurchase" ADD COLUMN     "customerEmailSentAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "ClassPurchase" ADD COLUMN     "customerEmailSentAt" TIMESTAMP(3);

-- Purchases already PAID before this change were handled by the previous
-- flow (their customer email, if any, was sent at payment). Mark them so a
-- later completion (e.g. a guest registering or logging in) never sends a
-- new confirmation for an old payment. Only the new column is written.
UPDATE "MembershipPurchase" SET "customerEmailSentAt" = "updatedAt" WHERE "paymentStatus" = 'PAID';
UPDATE "ClassPurchase" SET "customerEmailSentAt" = "updatedAt" WHERE "paymentStatus" = 'PAID';
