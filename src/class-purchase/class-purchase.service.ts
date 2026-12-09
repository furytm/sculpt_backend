/**
 * Standalone paid classes (Mat Pilates): one ClassPurchase pays for
 * exactly one selected GROUP session and confirms at most one booking.
 *
 *   initiateMatPilatesPurchase  validate the session (Mat Pilates, OPEN,
 *                               active schedule, two-hour rule, capacity),
 *                               the declaration and the customer; create a
 *                               PENDING purchase priced from the CLASS_PASS
 *                               plan (never the client); initialize Paymish.
 *   completeClassPurchase       after Paymish verification (callback or
 *                               webhook): mark PAID and confirm the one
 *                               booking. Idempotent under a row lock.
 *
 * No MemberMembership is ever created, so no credit is pooled, used or
 * restored. The booking is linked to the purchase (ClassPurchase.bookingId,
 * unique), recorded as PAYMISH, and capacity counts it as a GROUP booking.
 */
import crypto from "node:crypto";
import { BookingStatus, MembershipType, PaymentMethod, PaymentStatus, PlanKind, Prisma } from "@prisma/client";
import prisma from "../config/prisma.js";
import paymentService from "../payment/payment.service.js";
import bookingService from "../booking/booking.service.js";
import activityLog from "../activity-log/activity-log.service.js";
import { logger } from "../observability/logger.js";
import { isMatPilatesClass, MAT_PILATES_CLASS_NAME, MAT_PILATES_PLAN_SLUG } from "./mat-pilates.js";
import customerConfirmationService from "../notifications/customer-confirmation.service.js";
import { classSnapshot } from "../booking/booking-class-history.js";

export interface InitiateMatPilatesInput {
  sessionId: string;
  fullName: string;
  email: string;
  phone: string;
  /** The signed-in account, if any; otherwise a guest purchase by email. */
  userId: string | null;
  healthDeclaration?: { accepted?: boolean; notes?: string | null } | null;
}

export type ClassPurchaseOutcome =
  | { status: "CONFIRMED"; purchaseId: string; bookingId: string; newlyConfirmed: boolean; newlyPaid: boolean }
  | { status: "NEEDS_ATTENTION"; purchaseId: string; reason: string; newlyPaid: boolean };

const SESSION_INCLUDE = { schedule: true } as const;

/** Validity: one calendar month from the purchase, as Monthly plans expire. */
export function classPurchaseValidUntil(from: Date): Date {
  const until = bookingService.calculateMembershipExpiry(from, "Monthly", "/month");
  if (!until) throw new Error("Could not calculate the class validity.");
  return until;
}

async function loadMatPilatesPlan() {
  const plan = await prisma.membership.findUnique({ where: { slug: MAT_PILATES_PLAN_SLUG } });
  if (!plan || plan.kind !== PlanKind.CLASS_PASS || !plan.isActive) {
    throw new Error("Mat Pilates is not available to book right now.");
  }
  if (plan.type !== MembershipType.GROUP) {
    throw new Error("Mat Pilates is misconfigured: it must be a group class.");
  }
  if (!Number.isSafeInteger(plan.price) || plan.price <= 0) {
    throw new Error("Mat Pilates is misconfigured: its price is not set.");
  }
  return plan;
}

/** A confirmed booking on this session for the same person (account or email). */
async function existingBookingFor(
  client: Prisma.TransactionClient,
  sessionId: string,
  userId: string | null,
  email: string
) {
  return client.booking.findFirst({
    where: {
      sessionId,
      bookingStatus: BookingStatus.CONFIRMED,
      OR: [...(userId ? [{ userId }] : []), { email: { equals: email, mode: "insensitive" } }],
    },
    select: { id: true },
  });
}

export const classPurchaseService = {
  /** What the class costs and how long a purchase is valid (public). */
  async getMatPilatesOffer() {
    const plan = await loadMatPilatesPlan();
    return {
      className: MAT_PILATES_CLASS_NAME,
      name: plan.name,
      description: plan.description,
      bookingType: MembershipType.GROUP,
      price: plan.price,
      currency: "NGN",
      validity: "1 month",
      features: plan.features,
    };
  },

  async initiateMatPilatesPurchase(input: InitiateMatPilatesInput) {
    const email = input.email.trim().toLowerCase();
    const fullName = input.fullName.trim();
    const phone = input.phone.trim();

    if (input.healthDeclaration?.accepted !== true) {
      throw new Error("You must accept the Health Declaration to book this class.");
    }

    const plan = await loadMatPilatesPlan();

    const session = await prisma.classSession.findUnique({
      where: { id: input.sessionId },
      include: SESSION_INCLUDE,
    });
    if (!session) {
      throw new Error("Selected class session was not found.");
    }
    if (!isMatPilatesClass(session.schedule.className)) {
      throw new Error("This session is not a Mat Pilates class.");
    }

    // OPEN, active schedule, two-hour rule, private exclusivity, capacity;
    // and not already booked. (Re-checked under locks at confirmation.)
    await prisma.$transaction(async (tx) => {
      await bookingService.assertSessionAvailable(tx, session.id, MembershipType.GROUP);
      if (await existingBookingFor(tx, session.id, input.userId, email)) {
        throw new Error("You are already booked for this session.");
      }
    });

    const validFrom = new Date();
    const validUntil = classPurchaseValidUntil(validFrom);
    if (session.sessionDate > validUntil) {
      throw new Error("This session is outside the class's one-month validity.");
    }

    const paymentReference = `SL-MAT-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;

    const purchase = await prisma.classPurchase.create({
      data: {
        userId: input.userId,
        fullName,
        email,
        phone,
        membershipId: plan.id,
        className: MAT_PILATES_CLASS_NAME,
        sessionId: session.id,
        // Trusted price: the CLASS_PASS plan, never the request.
        amount: plan.price,
        currency: "NGN",
        paymentMethod: PaymentMethod.PAYMISH,
        paymentReference,
        paymentStatus: PaymentStatus.PENDING,
        validFrom,
        validUntil,
        healthDeclarationAccepted: true,
        healthDeclarationNotes: input.healthDeclaration?.notes?.trim() || null,
      },
    });

    const payment = await paymentService.initializeTransaction({
      email,
      amount: purchase.amount,
      reference: paymentReference,
    });

    const authorizationUrl =
      payment?.data?.authorization_url ??
      payment?.data?.authorizationUrl ??
      payment?.authorization_url ??
      payment?.authorizationUrl;

    if (!authorizationUrl) {
      throw new Error("Payment provider did not return a payment URL.");
    }

    activityLog.record({
      action: "class_purchase.initiate",
      stage: "PAYMENT_INITIALIZED",
      status: "INFO",
      actorType: input.userId ? "MEMBER" : "GUEST",
      userId: input.userId,
      subjectEmail: input.userId ? null : email,
      entityType: "CLASS_PURCHASE",
      entityId: purchase.id,
      paymentReference,
      description: "Mat Pilates payment link created; awaiting the customer's payment.",
      metadata: { purchaseId: purchase.id, amount: purchase.amount, classSessionId: session.id },
    });

    return {
      purchaseId: purchase.id,
      reference: paymentReference,
      authorizationUrl,
      amount: purchase.amount,
      currency: purchase.currency,
      validUntil: purchase.validUntil,
      session: {
        id: session.id,
        sessionDate: session.sessionDate,
        className: session.schedule.className,
        startTime: session.schedule.startTime,
        endTime: session.schedule.endTime,
        tutorName: session.schedule.tutorName,
      },
    };
  },

  /**
   * Completes a VERIFIED Paymish payment (the caller verified it). Safe to
   * call repeatedly (callback, webhook, retries): the purchase row is
   * locked, PAID is set once and at most one booking is ever created.
   *
   * If the session can no longer be booked (full, cancelled, started,
   * schedule inactive, already booked), the payment is still recorded as
   * PAID with bookingFailureReason set for an admin to rebook or refund.
   */
  async completeClassPurchase(paymentReference: string): Promise<ClassPurchaseOutcome> {
    const outcome = await prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM "ClassPurchase" WHERE "paymentReference" = ${paymentReference} FOR UPDATE`;

        const purchase = await tx.classPurchase.findUnique({
          where: { paymentReference },
          include: { session: { include: SESSION_INCLUDE } },
        });
        if (!purchase) {
          throw new Error("Class purchase not found.");
        }
        if (purchase.paymentMethod !== PaymentMethod.PAYMISH) {
          throw new Error("This purchase cannot be completed through the Paymish payment flow.");
        }

        const newlyPaid = purchase.paymentStatus !== PaymentStatus.PAID;
        const paidAt = purchase.paidAt ?? new Date();

        // Already confirmed: nothing more to do.
        if (purchase.bookingId) {
          if (newlyPaid) {
            await tx.classPurchase.update({
              where: { id: purchase.id },
              data: { paymentStatus: PaymentStatus.PAID, paidAt },
            });
          }
          return {
            status: "CONFIRMED" as const,
            purchaseId: purchase.id,
            bookingId: purchase.bookingId,
            newlyConfirmed: false,
            newlyPaid,
          };
        }

        // Lock the session, as every booking path does, then re-check it.
        await tx.$queryRaw`SELECT id FROM "ClassSession" WHERE id = ${purchase.sessionId} FOR UPDATE`;

        let reason: string | null = null;
        try {
          if (!isMatPilatesClass(purchase.session.schedule.className)) {
            throw new Error("This session is no longer a Mat Pilates class.");
          }
          await bookingService.assertSessionAvailable(tx, purchase.sessionId, MembershipType.GROUP);
          if (await existingBookingFor(tx, purchase.sessionId, purchase.userId, purchase.email)) {
            throw new Error("The customer is already booked for this session.");
          }
        } catch (error) {
          reason = error instanceof Error ? error.message : "The class could not be booked.";
        }

        if (reason) {
          await tx.classPurchase.update({
            where: { id: purchase.id },
            data: { paymentStatus: PaymentStatus.PAID, paidAt, bookingFailureReason: reason },
          });
          return { status: "NEEDS_ATTENTION" as const, purchaseId: purchase.id, reason, newlyPaid };
        }

        const session = purchase.session;
        const booking = await tx.booking.create({
          data: {
            fullName: purchase.fullName,
            email: purchase.email,
            phone: purchase.phone,
            userId: purchase.userId,
            classId: session.schedule.className,
            // The class and instructor as booked (booking history).
            ...classSnapshot(session.schedule),
            sessionId: session.id,
            scheduleId: session.scheduleId,
            bookingDate: session.sessionDate,
            preferredStartDate: session.sessionDate,
            membershipId: purchase.membershipId,
            // Paid by this purchase; never a membership credit.
            memberMembershipId: null,
            amount: purchase.amount,
            paymentReference: `${purchase.paymentReference}-BOOKING`,
            paymentMethod: PaymentMethod.PAYMISH,
            paymentStatus: PaymentStatus.PAID,
            bookingStatus: BookingStatus.CONFIRMED,
          },
        });

        // The declaration accepted at checkout, as for a membership's first class.
        await tx.healthSafetyForm.create({
          data: {
            bookingId: booking.id,
            userId: purchase.userId,
            accepted: true,
            declarationVersion: bookingService.HEALTH_DECLARATION_VERSION,
            notes: purchase.healthDeclarationNotes,
            acceptedAt: purchase.createdAt,
            submittedAt: purchase.createdAt,
            screeningAnswers: {},
            consent: [],
          },
        });

        await tx.classPurchase.update({
          where: { id: purchase.id },
          data: {
            paymentStatus: PaymentStatus.PAID,
            paidAt,
            bookingId: booking.id,
            bookingFailureReason: null,
          },
        });

        return {
          status: "CONFIRMED" as const,
          purchaseId: purchase.id,
          bookingId: booking.id,
          newlyConfirmed: true,
          newlyPaid,
        };
      },
      { maxWait: 10000, timeout: 15000 }
    );

    activityLog.record({
      action: "class_purchase.completion",
      stage: outcome.status === "CONFIRMED" ? "SUCCEEDED" : "WARNING",
      status: outcome.status === "CONFIRMED" ? "SUCCESS" : "WARNING",
      entityType: "CLASS_PURCHASE",
      entityId: outcome.purchaseId,
      paymentReference,
      correlationId: paymentReference,
      errorCode: outcome.status === "CONFIRMED" ? null : "CLASS_NOT_BOOKED",
      errorMessage: outcome.status === "CONFIRMED" ? null : outcome.reason,
      description:
        outcome.status === "CONFIRMED"
          ? "Mat Pilates payment received and class booked."
          : "Mat Pilates payment received, but the class could not be booked; needs admin follow-up.",
      dedupeKey: `class_purchase.completion:${paymentReference}:${outcome.status}`,
      metadata: {
        purchaseId: outcome.purchaseId,
        ...(outcome.status === "CONFIRMED" ? { bookingId: outcome.bookingId } : {}),
      },
    });

    // The customer's confirmation email: only once the booking is confirmed,
    // and once per purchase however many times completion runs.
    if (outcome.status === "CONFIRMED") {
      await customerConfirmationService.sendClassPurchaseConfirmationOnce(paymentReference);
    }

    // The calendar event is added after commit and never undoes the booking.
    if (outcome.status === "CONFIRMED" && outcome.newlyConfirmed) {
      try {
        const booking = await prisma.booking.findUnique({
          where: { id: outcome.bookingId },
          include: { membership: true, memberMembership: true, session: { include: { schedule: true } } },
        });
        if (booking) await bookingService.addBookingCalendarEvent(booking);
      } catch (error) {
        logger.warn("class_purchase.calendar_failed", {
          reference: paymentReference,
          errorName: error instanceof Error ? error.name : typeof error,
        });
      }
    }

    return outcome;
  },

  /** Public status by payment reference (confirmation page): no personal data. */
  async getConfirmation(paymentReference: string) {
    const purchase = await prisma.classPurchase.findUnique({
      where: { paymentReference },
      select: {
        paymentReference: true,
        className: true,
        amount: true,
        currency: true,
        paymentStatus: true,
        validUntil: true,
        bookingFailureReason: true,
        booking: { select: { id: true, bookingStatus: true } },
        session: { select: { id: true, sessionDate: true, schedule: { select: { startTime: true, endTime: true, tutorName: true } } } },
      },
    });
    if (!purchase) return null;
    return {
      paymentReference: purchase.paymentReference,
      className: purchase.className,
      amount: purchase.amount,
      currency: purchase.currency,
      paymentStatus: purchase.paymentStatus,
      validUntil: purchase.validUntil,
      bookingStatus: purchase.booking?.bookingStatus ?? null,
      needsAttention: purchase.paymentStatus === PaymentStatus.PAID && !purchase.booking,
      session: {
        id: purchase.session.id,
        sessionDate: purchase.session.sessionDate,
        startTime: purchase.session.schedule.startTime,
        endTime: purchase.session.schedule.endTime,
        tutorName: purchase.session.schedule.tutorName,
      },
    };
  },
};

export default classPurchaseService;
