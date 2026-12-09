/**
 * Customer confirmation emails for verified purchases, sent exactly once.
 *
 *   sendMembershipPurchaseConfirmationOnce  NEW (guest or signed in),
 *                                           RENEWAL, UPGRADE: after the
 *                                           purchase is completed (PAID).
 *   sendClassPurchaseConfirmationOnce       standalone class (Mat Pilates):
 *                                           only once its booking is
 *                                           confirmed.
 *
 * Once only: the caller that atomically claims the purchase
 * (customerEmailSentAt NULL -> now, on a PAID purchase) sends; every other
 * call (duplicate callbacks, webhooks, retries, a later registration or
 * login completing the same purchase) finds it claimed and sends nothing.
 * If sending fails the claim is released, so a later retry may send it.
 *
 * Never throws: an email problem never affects a payment or booking.
 * Ordinary bookings paid with membership credits never come here.
 */
import { BookingStatus, MembershipPurchaseType, PaymentMethod, PaymentStatus } from "@prisma/client";
import prisma from "../config/prisma.js";
import activityLog from "../activity-log/activity-log.service.js";
import { logger } from "../observability/logger.js";
import {
  ConfirmationLinks,
  sendClassPurchaseConfirmationEmail,
  sendMembershipConfirmationEmail,
} from "../utils/mailer.js";

export type ConfirmationResult = { sent: true } | { sent: false; reason: "ALREADY_SENT_OR_NOT_ELIGIBLE" | "FAILED" };

function frontendUrl() {
  const url = process.env.FRONTEND_URL?.trim().replace(/\/$/, "");
  if (!url) throw new Error("FRONTEND_URL is not configured.");
  return url;
}

/** The existing registration/login links (with the purchase reference). */
function guestLinks(reference: string): ConfirmationLinks {
  const base = frontendUrl();
  return {
    kind: "guest",
    registrationUrl: `${base}/register?reference=${encodeURIComponent(reference)}`,
    loginUrl: `${base}/login?reference=${encodeURIComponent(reference)}`,
  };
}

function memberLinks(): ConfirmationLinks {
  return { kind: "member", dashboardUrl: `${frontendUrl()}/dashboard` };
}

function recordFailure(kind: "MEMBERSHIP" | "CLASS", reference: string, error: unknown) {
  const message = error instanceof Error ? error.message : "Unknown error.";
  logger.warn("customer_confirmation_email.failed", { reference, kind, errorMessage: message });
  activityLog.record({
    action: kind === "MEMBERSHIP" ? "membership.purchase_completion" : "class_purchase.completion",
    stage: "WARNING",
    status: "WARNING",
    paymentReference: reference,
    correlationId: reference,
    errorCode: "CUSTOMER_EMAIL_FAILED",
    errorMessage: message,
    description: "Payment completed, but the customer confirmation email could not be sent.",
    metadata: { notification: "customer_email" },
  });
}

export const customerConfirmationService = {
  async sendMembershipPurchaseConfirmationOnce(paymentReference: string): Promise<ConfirmationResult> {
    const claimedAt = new Date();
    let claimed = false;

    try {
      const claim = await prisma.membershipPurchase.updateMany({
        where: {
          paymentReference,
          paymentMethod: PaymentMethod.PAYMISH,
          paymentStatus: PaymentStatus.PAID,
          customerEmailSentAt: null,
        },
        data: { customerEmailSentAt: claimedAt },
      });
      if (claim.count !== 1) return { sent: false, reason: "ALREADY_SENT_OR_NOT_ELIGIBLE" };
      claimed = true;

      const purchase = await prisma.membershipPurchase.findUnique({
        where: { paymentReference },
        include: {
          membership: true,
          memberMembership: true,
          firstSession: { include: { schedule: true } },
          // Renewals and upgrades store no name on the purchase.
          user: { select: { fullName: true } },
        },
      });
      if (!purchase || !purchase.memberMembership) {
        throw new Error("The completed membership was not found.");
      }

      const membership = purchase.memberMembership;
      const links = purchase.userId ? memberLinks() : guestLinks(paymentReference);

      let firstClass = null;
      if (purchase.type === MembershipPurchaseType.NEW && purchase.firstSession) {
        const firstBooking = await prisma.booking.findUnique({
          where: { paymentReference: `${paymentReference}-FIRST-BOOKING` },
          select: { bookingStatus: true },
        });
        const session = purchase.firstSession;
        firstClass = {
          className: session.schedule.className,
          sessionDate: session.sessionDate,
          startTime: session.schedule.startTime,
          endTime: session.schedule.endTime,
          tutorName: session.schedule.tutorName,
          // A guest's first class is booked when they create an account
          // or log in; a member's was attempted during completion.
          status:
            firstBooking?.bookingStatus === BookingStatus.CONFIRMED
              ? ("BOOKED" as const)
              : purchase.userId
                ? ("NOT_BOOKED" as const)
                : ("PENDING_ACCOUNT" as const),
        };
      }

      let previousMembershipName: string | null = null;
      if (purchase.type === MembershipPurchaseType.UPGRADE && purchase.previousMemberMembershipId) {
        const previous = await prisma.memberMembership.findUnique({
          where: { id: purchase.previousMemberMembershipId },
          include: { membership: { select: { name: true } } },
        });
        previousMembershipName = previous?.membership.name ?? null;
      }

      const credits =
        membership.creditsTotal === null
          ? null
          : purchase.type === MembershipPurchaseType.UPGRADE
            ? Math.max(membership.creditsTotal - membership.creditsUsed, 0)
            : membership.creditsTotal;

      await sendMembershipConfirmationEmail({
        to: purchase.email,
        fullName: purchase.fullName || purchase.user?.fullName || "Sculpt LAB member",
        purchaseType: purchase.type,
        membershipName: purchase.membership.name,
        amount: purchase.amount,
        paymentReference,
        credits,
        startDate: membership.startDate,
        expiryDate: membership.expiryDate,
        previousMembershipName,
        carriedCredits: purchase.carriedCredits,
        firstClass,
        links,
      });

      logger.info("customer_confirmation_email.sent", { reference: paymentReference, kind: purchase.type });
      return { sent: true };
    } catch (error) {
      if (claimed) {
        // Release only our own claim, so a later retry can send it.
        await prisma.membershipPurchase
          .updateMany({ where: { paymentReference, customerEmailSentAt: claimedAt }, data: { customerEmailSentAt: null } })
          .catch(() => undefined);
      }
      recordFailure("MEMBERSHIP", paymentReference, error);
      return { sent: false, reason: "FAILED" };
    }
  },

  async sendClassPurchaseConfirmationOnce(paymentReference: string): Promise<ConfirmationResult> {
    const claimedAt = new Date();
    let claimed = false;

    try {
      // Only a PAID purchase whose booking was made.
      const claim = await prisma.classPurchase.updateMany({
        where: {
          paymentReference,
          paymentStatus: PaymentStatus.PAID,
          bookingId: { not: null },
          customerEmailSentAt: null,
        },
        data: { customerEmailSentAt: claimedAt },
      });
      if (claim.count !== 1) return { sent: false, reason: "ALREADY_SENT_OR_NOT_ELIGIBLE" };
      claimed = true;

      const purchase = await prisma.classPurchase.findUnique({
        where: { paymentReference },
        include: {
          session: { include: { schedule: true } },
          booking: { select: { bookingStatus: true } },
        },
      });
      if (!purchase || purchase.booking?.bookingStatus !== BookingStatus.CONFIRMED) {
        throw new Error("The class booking is not confirmed.");
      }

      const session = purchase.session;
      await sendClassPurchaseConfirmationEmail({
        to: purchase.email,
        fullName: purchase.fullName,
        session: {
          className: purchase.className,
          sessionDate: session.sessionDate,
          startTime: session.schedule.startTime,
          endTime: session.schedule.endTime,
          tutorName: session.schedule.tutorName,
        },
        amount: purchase.amount,
        paymentReference,
        // A guest's class booking is linked to their account when they
        // register or log in with this email (class-purchase-linking).
        links: purchase.userId
          ? memberLinks()
          : {
              kind: "guestClass",
              registrationUrl: `${frontendUrl()}/register?reference=${encodeURIComponent(paymentReference)}`,
              loginUrl: `${frontendUrl()}/login?reference=${encodeURIComponent(paymentReference)}`,
            },
      });

      logger.info("customer_confirmation_email.sent", { reference: paymentReference, kind: "CLASS" });
      return { sent: true };
    } catch (error) {
      if (claimed) {
        await prisma.classPurchase
          .updateMany({ where: { paymentReference, customerEmailSentAt: claimedAt }, data: { customerEmailSentAt: null } })
          .catch(() => undefined);
      }
      recordFailure("CLASS", paymentReference, error);
      return { sent: false, reason: "FAILED" };
    }
  },
};

export default customerConfirmationService;
