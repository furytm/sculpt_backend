/**
 * Mat Pilates: a standalone paid GROUP class, bought one session at a
 * time through a ClassPurchase (see class-purchase.service.ts).
 *
 * Its catalogue row is a Membership with kind CLASS_PASS: it gives the
 * trusted price and the Booking.membershipId every booking needs, and is
 * never an ordinary membership (never listed, bought, renewed, upgraded,
 * assigned or pooled). A Mat Pilates session is one whose schedule's
 * class name is "Mat Pilates".
 */
import { PlanKind } from "@prisma/client";

export const MAT_PILATES_CLASS_NAME = "Mat Pilates";
export const MAT_PILATES_PLAN_SLUG = "mat-pilates-class";

/** "Mat Pilates" in any case or spacing. */
export function isMatPilatesClass(className: string | null | undefined): boolean {
  return (className ?? "").trim().replace(/\s+/g, " ").toLowerCase() === MAT_PILATES_CLASS_NAME.toLowerCase();
}

/** A plan's kind; rows created before the column existed are memberships. */
export function isClassPass(plan: { kind?: PlanKind | null } | null | undefined): boolean {
  return plan?.kind === PlanKind.CLASS_PASS;
}

export const NOT_A_MEMBERSHIP_PLAN_MESSAGE =
  "This plan is a standalone class, not a membership. Buy it from its class page.";

export const MAT_PILATES_NEEDS_CLASS_PURCHASE_MESSAGE =
  "Mat Pilates is booked and paid for per class. Membership credits can't be used for it.";

/** Refuses a CLASS_PASS plan wherever an ordinary membership is expected. */
export function assertMembershipPlan(plan: { kind?: PlanKind | null } | null | undefined) {
  if (isClassPass(plan)) {
    throw new Error(NOT_A_MEMBERSHIP_PLAN_MESSAGE);
  }
}

/**
 * Admin bookings recorded with a class type/rate (paid offline, or an
 * offline attendee): a Mat Pilates session is recorded at the Mat
 * Pilates rate, and that rate is never used for another class.
 */
export function assertRatePlanMatchesSession(
  schedule: { className: string },
  plan: { kind?: PlanKind | null } | null | undefined
) {
  const mat = isMatPilatesClass(schedule.className);
  if (mat && !isClassPass(plan)) {
    throw new Error("Record a Mat Pilates booking with the Mat Pilates class rate.");
  }
  if (!mat && isClassPass(plan)) {
    throw new Error("The Mat Pilates class rate can only be used for Mat Pilates sessions.");
  }
}

/** Refuses a Mat Pilates session wherever a membership would pay for it. */
export function assertNotMatPilatesSession(schedule: { className: string } | null | undefined) {
  if (schedule && isMatPilatesClass(schedule.className)) {
    throw new Error(MAT_PILATES_NEEDS_CLASS_PURCHASE_MESSAGE);
  }
}
