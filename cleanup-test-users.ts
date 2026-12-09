
import "dotenv/config";
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

const EMAIL = "kashishkhurana01@gmail.com";
const PAYMENT_REFERENCE = "SL-1796146799502-30ace7ec";
const PURCHASE_ID = "cmx4z3ztn0078r4356pyilckb"; // Replace with the complete ID from Neon if different.

async function main() {
  console.log("\n=== KASHISH PAYMENT INVESTIGATION ===");

  const user = await prisma.user.findUnique({
    where: { email: EMAIL },
  });

  console.log("\nUSER:");
  console.dir(user, { depth: 3 });

  const purchase = await prisma.membershipPurchase.findFirst({
    where: {
      OR: [
        { paymentReference: PAYMENT_REFERENCE },
        { id: PURCHASE_ID },
      ],
    },
  });

  console.log("\nMEMBERSHIP PURCHASE:");
  console.dir(purchase, { depth: 5 });

  if (!purchase) {
    console.log("\nPurchase not found.");
    return;
  }

  const membership = await prisma.memberMembership.findMany({
    where: {
      membershipPurchaseId: purchase.id,
    },
    include: {
      membership: true,
      bookings: true,
    },
  });

  console.log("\nMEMBERSHIP RECORDS:");
  console.dir(membership, { depth: 6 });

  const bookings = await prisma.booking.findMany({
    where: {
      OR: [
        { paymentReference: PAYMENT_REFERENCE },
        ...(user ? [{ userId: user.id }] : []),
      ],
    },
    include: {
      session: true,
    },
    orderBy: { createdAt: "desc" },
    take: 20,
  });

  console.log("\nRELATED BOOKINGS:");
  console.dir(bookings, { depth: 5 });

  console.log("\n=== INVESTIGATION COMPLETE ===");
  console.log("Read-only inspection. No records modified.");
}

main()
  .catch(console.error)
  .finally(async () => {
    await prisma.$disconnect();
  });
