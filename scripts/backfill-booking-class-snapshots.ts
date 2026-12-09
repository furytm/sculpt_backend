/**
 * Backfill Booking.classNameAtBooking / instructorNameAtBooking for
 * bookings made before those columns existed.
 *
 *   DRY RUN (default): reads only and prints what it would do.
 *     npx tsx scripts/backfill-booking-class-snapshots.ts
 *   APPLY the reliable values:
 *     npx tsx scripts/backfill-booking-class-snapshots.ts --apply
 *   ALSO apply the unverified ones (see below):
 *     npx tsx scripts/backfill-booking-class-snapshots.ts --apply --include-unverified
 *
 * Uses DATABASE_URL. Never changes a booking that already has a snapshot,
 * and never touches anything but these two columns.
 *
 * How each booking is classified:
 *   RELIABLE   Booking.classId (the class name stored on the booking when
 *              it was created) -> classNameAtBooking. The instructor is
 *              taken from its schedule only while that schedule still has
 *              the same class; otherwise it is left empty.
 *   UNVERIFIED No classId: the only source is the schedule's CURRENT class
 *              name, which is right only if the schedule has not been
 *              renamed since. Applied only with --include-unverified, and
 *              only correct if run BEFORE any schedule rename (e.g. before
 *              the seed renames THU-12-INTERMEDIATE).
 *   NO_CLASS   No class at all (e.g. a membership-only offline booking):
 *              nothing to record.
 * Bookings whose classId differs from their schedule's current class are
 * listed: the schedule was renamed since, or the name was supplied by the
 * client at checkout. The recorded classId is kept.
 */
import { PrismaClient } from "@prisma/client";

const apply = process.argv.includes("--apply");
const includeUnverified = process.argv.includes("--include-unverified");

const prisma = new PrismaClient();

type Plan = {
  id: string;
  reference: string;
  status: string;
  createdAt: Date;
  kind: "RELIABLE" | "UNVERIFIED" | "NO_CLASS";
  className: string | null;
  instructorName: string | null;
  scheduleCode: string | null;
  currentClassName: string | null;
};

async function main() {
  const bookings = await prisma.booking.findMany({
    where: { classNameAtBooking: null },
    select: {
      id: true,
      paymentReference: true,
      bookingStatus: true,
      createdAt: true,
      classId: true,
      session: { select: { schedule: { select: { code: true, className: true, tutorName: true } } } },
      schedule: { select: { code: true, className: true, tutorName: true } },
    },
    orderBy: { createdAt: "asc" },
  });

  const plans: Plan[] = bookings.map((booking) => {
    const schedule = booking.session?.schedule ?? booking.schedule ?? null;
    const recorded = booking.classId?.trim() || null;
    const base = {
      id: booking.id,
      reference: booking.paymentReference,
      status: booking.bookingStatus,
      createdAt: booking.createdAt,
      scheduleCode: schedule?.code ?? null,
      currentClassName: schedule?.className ?? null,
    };
    if (recorded) {
      return {
        ...base,
        kind: "RELIABLE" as const,
        className: recorded,
        instructorName: schedule && schedule.className === recorded ? schedule.tutorName : null,
      };
    }
    if (schedule) {
      return { ...base, kind: "UNVERIFIED" as const, className: schedule.className, instructorName: schedule.tutorName };
    }
    return { ...base, kind: "NO_CLASS" as const, className: null, instructorName: null };
  });

  const reliable = plans.filter((plan) => plan.kind === "RELIABLE");
  const unverified = plans.filter((plan) => plan.kind === "UNVERIFIED");
  const noClass = plans.filter((plan) => plan.kind === "NO_CLASS");
  const renamed = reliable.filter((plan) => plan.currentClassName !== null && plan.currentClassName !== plan.className);

  console.log(`Bookings without a class snapshot: ${plans.length}`);
  console.log(`  RELIABLE   (from the class recorded on the booking): ${reliable.length}`);
  console.log(`  UNVERIFIED (only the schedule's current class):       ${unverified.length}`);
  console.log(`  NO_CLASS   (no class to record):                      ${noClass.length}`);

  if (renamed.length) {
    console.log(`\nRecorded class differs from the schedule's current class (${renamed.length}); the recorded one is kept, instructor left empty:`);
    for (const plan of renamed) {
      console.log(`  ${plan.reference}  recorded "${plan.className}"  schedule ${plan.scheduleCode} now "${plan.currentClassName}"`);
    }
  }
  if (unverified.length) {
    console.log(`\nUNVERIFIED: original class can't be established from the booking itself (${unverified.length}):`);
    for (const plan of unverified) {
      console.log(`  ${plan.reference}  ${plan.status}  ${plan.createdAt.toISOString()}  schedule ${plan.scheduleCode} now "${plan.currentClassName}"`);
    }
  }

  if (!apply) {
    console.log("\nDry run: nothing was changed. Re-run with --apply to write the RELIABLE values.");
    return;
  }

  const toWrite = includeUnverified ? [...reliable, ...unverified] : reliable;
  let written = 0;
  await prisma.$transaction(async (tx) => {
    for (const plan of toWrite) {
      // Only if still empty: never overwrites a snapshot.
      const result = await tx.booking.updateMany({
        where: { id: plan.id, classNameAtBooking: null },
        data: { classNameAtBooking: plan.className, instructorNameAtBooking: plan.instructorName },
      });
      written += result.count;
    }
  }, { timeout: 120_000 });

  console.log(`\nApplied: ${written} booking(s) updated (${includeUnverified ? "RELIABLE + UNVERIFIED" : "RELIABLE only"}).`);
}

main()
  .catch((error) => {
    console.error("Backfill failed:", error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
