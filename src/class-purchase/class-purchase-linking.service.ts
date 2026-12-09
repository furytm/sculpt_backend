/**
 * Links a guest's paid standalone class purchases (Mat Pilates) to their
 * account when they register or log in with the same email, so the
 * bookings appear in My Bookings. Same idea as the existing membership
 * recovery at login; no extra step for the customer.
 *
 * Eligible: ClassPurchase with no account, PAID, and the account's email.
 * Linking sets only userId on the purchase, its booking and that
 * booking's health form; amount, statuses and references are never
 * changed, nothing is created, and a purchase awaiting admin review (no
 * booking) is linked as it is, never confirmed here.
 *
 * Transactional (all of one call or none) and idempotent: every update is
 * conditional on the row still having no account, so a repeat, a race or
 * another account can never re-link or take a purchase.
 */
import { PaymentStatus } from "@prisma/client";
import prisma from "../config/prisma.js";
import activityLog from "../activity-log/activity-log.service.js";
import { logger } from "../observability/logger.js";

export interface LinkedPurchase {
  paymentReference: string;
  className: string;
  bookingId: string | null;
  /** Paid, but the class could not be booked: still with the studio. */
  needsAttention: boolean;
}

export const classPurchaseLinkingService = {
  async linkGuestClassPurchases(userId: string, source: string): Promise<LinkedPurchase[]> {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, email: true },
    });
    if (!user) return [];
    const email = user.email.trim().toLowerCase();

    const linked = await prisma.$transaction(async (tx) => {
      const candidates = await tx.classPurchase.findMany({
        where: {
          userId: null,
          paymentStatus: PaymentStatus.PAID,
          email: { equals: email, mode: "insensitive" },
        },
        select: { id: true, email: true, bookingId: true, paymentReference: true, className: true },
        orderBy: { createdAt: "asc" },
      });

      const done: LinkedPurchase[] = [];
      for (const purchase of candidates) {
        if (purchase.email.trim().toLowerCase() !== email) continue;
        // Only while still unowned and paid (a repeat or race links nothing).
        const claimed = await tx.classPurchase.updateMany({
          where: { id: purchase.id, userId: null, paymentStatus: PaymentStatus.PAID },
          data: { userId: user.id },
        });
        if (claimed.count !== 1) continue;

        if (purchase.bookingId) {
          await tx.booking.updateMany({
            where: { id: purchase.bookingId, userId: null },
            data: { userId: user.id },
          });
          await tx.healthSafetyForm.updateMany({
            where: { bookingId: purchase.bookingId, userId: null },
            data: { userId: user.id },
          });
        }

        done.push({
          paymentReference: purchase.paymentReference,
          className: purchase.className,
          bookingId: purchase.bookingId,
          needsAttention: !purchase.bookingId,
        });
      }
      return done;
    });

    for (const purchase of linked) {
      activityLog.record({
        action: "class_purchase.linked",
        stage: "SUCCEEDED",
        status: "SUCCESS",
        userId: user.id,
        entityType: "CLASS_PURCHASE",
        paymentReference: purchase.paymentReference,
        description: "Guest class purchase linked to the customer's account.",
        dedupeKey: `class_purchase.linked:${purchase.paymentReference}`,
        metadata: { source, ...(purchase.bookingId ? { bookingId: purchase.bookingId } : {}) },
      });
    }
    if (linked.length) {
      logger.info("class_purchase.linked", { userId: user.id, count: linked.length, source });
    }
    return linked;
  },

  /** Never throws: linking must not affect registration or login. */
  async linkQuietly(userId: string, source: string) {
    try {
      return await this.linkGuestClassPurchases(userId, source);
    } catch (error) {
      logger.warn("class_purchase.link_failed", {
        userId,
        source,
        errorName: error instanceof Error ? error.name : typeof error,
      });
      return null;
    }
  },
};

export default classPurchaseLinkingService;
