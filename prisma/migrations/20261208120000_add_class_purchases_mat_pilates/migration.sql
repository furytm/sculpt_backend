-- Mat Pilates: standalone class purchases.
-- Additive only: a new enum, a new Membership.kind column (default
-- MEMBERSHIP, so every existing plan stays an ordinary membership) and a
-- new ClassPurchase table. No existing row or column changes.

-- CreateEnum
CREATE TYPE "PlanKind" AS ENUM ('MEMBERSHIP', 'CLASS_PASS');

-- AlterTable
ALTER TABLE "Membership" ADD COLUMN     "kind" "PlanKind" NOT NULL DEFAULT 'MEMBERSHIP';

-- CreateTable
CREATE TABLE "ClassPurchase" (
    "id" TEXT NOT NULL,
    "userId" TEXT,
    "fullName" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "phone" TEXT NOT NULL,
    "membershipId" TEXT NOT NULL,
    "className" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL,
    "bookingId" TEXT,
    "amount" INTEGER NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'NGN',
    "paymentMethod" "PaymentMethod" NOT NULL DEFAULT 'PAYMISH',
    "paymentReference" TEXT NOT NULL,
    "paymentStatus" "PaymentStatus" NOT NULL DEFAULT 'PENDING',
    "paidAt" TIMESTAMP(3),
    "validFrom" TIMESTAMP(3) NOT NULL,
    "validUntil" TIMESTAMP(3) NOT NULL,
    "healthDeclarationAccepted" BOOLEAN NOT NULL DEFAULT false,
    "healthDeclarationNotes" TEXT,
    "bookingFailureReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ClassPurchase_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ClassPurchase_bookingId_key" ON "ClassPurchase"("bookingId");

-- CreateIndex
CREATE UNIQUE INDEX "ClassPurchase_paymentReference_key" ON "ClassPurchase"("paymentReference");

-- CreateIndex
CREATE INDEX "ClassPurchase_userId_idx" ON "ClassPurchase"("userId");

-- CreateIndex
CREATE INDEX "ClassPurchase_email_idx" ON "ClassPurchase"("email");

-- CreateIndex
CREATE INDEX "ClassPurchase_sessionId_idx" ON "ClassPurchase"("sessionId");

-- CreateIndex
CREATE INDEX "ClassPurchase_paymentStatus_idx" ON "ClassPurchase"("paymentStatus");

-- AddForeignKey
ALTER TABLE "ClassPurchase" ADD CONSTRAINT "ClassPurchase_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ClassPurchase" ADD CONSTRAINT "ClassPurchase_membershipId_fkey" FOREIGN KEY ("membershipId") REFERENCES "Membership"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ClassPurchase" ADD CONSTRAINT "ClassPurchase_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "ClassSession"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ClassPurchase" ADD CONSTRAINT "ClassPurchase_bookingId_fkey" FOREIGN KEY ("bookingId") REFERENCES "Booking"("id") ON DELETE SET NULL ON UPDATE CASCADE;

