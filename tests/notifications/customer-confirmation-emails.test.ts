/* eslint-disable @typescript-eslint/no-explicit-any -- loosely typed fake rows, HTTP bodies and email payloads */
/**
 * Customer confirmation emails for verified purchases, through the real
 * app and services (callback, webhook completion, registration) over the
 * in-memory fake Prisma. The `resend` package is mocked so the REAL email
 * templates render and every sent email can be inspected.
 *
 *   1. guest membership only          2. guest membership + first class
 *   3. member renewal                 4. member upgrade
 *   5. member Mat Pilates             (+ guest Mat Pilates)
 *
 * And no customer email for credit bookings, pending/failed/unverified
 * payments or an unconfirmed Mat Pilates booking; never twice.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { createFakePrisma } from "../helpers/fake-prisma";

process.env.JWT_ACCESS_SECRET = "test-access-secret";
process.env.JWT_REFRESH_SECRET = "test-refresh-secret";
process.env.RESEND_API_KEY = "re_test_dummy";
process.env.FRONTEND_URL = "https://sculptlab.test";
process.env.ADMIN_PAYMENT_EMAIL = "payments@sculptlab.test";

const fake = createFakePrisma();
vi.mock("../../src/config/prisma.js", () => ({ default: fake.prisma }));

const sent = vi.hoisted(() => ({ emails: [] as any[], failNext: 0 }));
vi.mock("resend", () => ({
  Resend: class {
    emails = {
      send: vi.fn(async (email: any) => {
        if (sent.failNext > 0) {
          sent.failNext -= 1;
          return { data: null, error: { message: "Resend is down" } };
        }
        sent.emails.push(email);
        return { data: { id: `email_${sent.emails.length}` }, error: null };
      }),
    };
  },
}));

const paymish = vi.hoisted(() => ({
  initializeTransaction: vi.fn(async ({ reference }: { reference: string }) => ({
    status: true,
    data: { authorization_url: `https://pay.test/${reference}`, reference },
  })),
  verifyTransaction: vi.fn(),
  handleWebhook: vi.fn(),
}));
vi.mock("../../src/payment/payment.service.js", () => ({ default: paymish }));
vi.mock("../../src/google-calendar/google-calendar.service.js", () => ({
  googleCalendarService: {
    createBookingEvent: vi.fn(async () => ({ eventId: "evt_1", eventUrl: "https://cal.test/evt_1" })),
    deleteBookingEvent: vi.fn(async () => undefined),
  },
}));
const adminNotifications = vi.hoisted(() => ({ createForAllAdmins: vi.fn(async () => ({ created: 1, pushSent: 0 })) }));
vi.mock("../../src/admin/admin-notification.service.js", () => ({ adminNotificationService: adminNotifications }));

let app: any;
let tokenFor: (user: any) => string;
let membershipService: any;
let classPurchaseService: any;
let authService: any;

const DAY = 86_400_000;
const MEMBER = { id: "member_1", email: "mina@example.com", role: "MEMBER", fullName: "Mina Member" };
const auth = (user: any) => ({ Authorization: `Bearer ${tokenFor(user)}` });
const utcDay = (offset: number) => {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) + offset * DAY);
};

let fivePlan: any;
let tenPlan: any;
let reformer: any;
let matSession: any;

/** Emails to the customer (not the admin payment notification). */
const customerEmails = (to?: string) =>
  sent.emails.filter((email) => email.to !== process.env.ADMIN_PAYMENT_EMAIL && (!to || email.to === to));
const adminEmails = () => sent.emails.filter((email) => email.to === process.env.ADMIN_PAYMENT_EMAIL);

function addSession(className: string, days = 3, tutorName = "Betty") {
  const schedule = fake.insert("schedule", {
    className, tutorName, code: `S${fake.tables.schedule.length + 1}`, dayOfWeek: "MONDAY",
    startTime: "10:00", endTime: "11:00", capacity: 5, isActive: true,
  });
  return fake.insert("classSession", { scheduleId: schedule.id, sessionDate: utcDay(days), status: "OPEN" });
}

const verified = (reference: string) =>
  paymish.verifyTransaction.mockResolvedValueOnce({ status: "success", data: { status: "COMPLETED", reference } });
const callback = (reference: string) => request(app).get(`/api/payments/callback?reference=${encodeURIComponent(reference)}`);
const paid = async (reference: string) => {
  verified(reference);
  const response = await callback(reference);
  expect(response.status).toBe(302);
  return response;
};

function guestPurchase(extra: any = {}) {
  return membershipService.initiateNewMembershipPurchase({
    membershipId: fivePlan.id,
    fullName: "Gina Guest",
    email: "gina@example.com",
    phone: "08011112222",
    userId: null,
    ...extra,
  });
}

function memberHolds(plan: any, overrides: any = {}) {
  return fake.insert("memberMembership", {
    userId: MEMBER.id, membershipId: plan.id, status: "ACTIVE", startDate: utcDay(-10), expiryDate: utcDay(20),
    creditsTotal: plan.classLimit, creditsUsed: 2, membershipNumber: "SL-0001", ...overrides,
  });
}

beforeAll(async () => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  app = (await import("../../src/app.js")).default;
  membershipService = (await import("../../src/membership/membership.service.js")).default;
  classPurchaseService = (await import("../../src/class-purchase/class-purchase.service.js")).default;
  authService = (await import("../../src/auth/auth.service.js")).default;
  const { generateAccessToken } = await import("../../src/utils/jwt.js");
  tokenFor = (user) => generateAccessToken({ userId: user.id, email: user.email, role: user.role } as any);
}, 60_000);

beforeEach(() => {
  fake.reset();
  sent.emails.length = 0;
  sent.failNext = 0;
  paymish.verifyTransaction.mockReset();
  adminNotifications.createForAllAdmins.mockClear();
  fake.insert("user", { ...MEMBER, phone: "08000000000", password: "x" });
  fivePlan = fake.insert("membership", { name: "5 Classes/Month", slug: "monthly-5", type: "GROUP", price: 90000, period: "/month", classLimit: 5, duration: "Monthly", isActive: true, features: [] });
  tenPlan = fake.insert("membership", { name: "10 Classes/Month", slug: "monthly-10", type: "GROUP", price: 177000, period: "/month", classLimit: 10, duration: "Monthly", isActive: true, features: [] });
  fake.insert("membership", { name: "Mat Pilates Class", slug: "mat-pilates-class", kind: "CLASS_PASS", type: "GROUP", price: 15000, period: "per class", classLimit: 1, duration: "Single", isActive: true, features: [] });
  reformer = addSession("Reformer Stretch", 3, "Hope");
  matSession = addSession("Mat Pilates", 4, "Betty");
});

describe("1. guest buys a membership only", () => {
  it("one membership confirmation with the registration link; no first class claimed; admin notified", async () => {
    const { reference } = await guestPurchase();
    await paid(reference);

    const [email, ...more] = customerEmails("gina@example.com");
    expect(more).toHaveLength(0);
    expect(email.subject).toBe("Your Sculpt LAB membership is confirmed — 5 Classes/Month");
    expect(email.html).toContain("Welcome to Sculpt LAB, Gina Guest!");
    expect(email.html).toContain("5 Classes/Month");
    expect(email.html).toContain(reference);
    expect(email.html).toMatch(/₦\s?90,000/);
    expect(email.html).toContain(`https://sculptlab.test/register?reference=${reference}`);
    expect(email.html).toContain(`https://sculptlab.test/login?reference=${reference}`);
    expect(email.html).toContain("Starts on the date of your first class");
    expect(email.html).not.toMatch(/first class is booked|selected first class/);

    // Administrator notifications are unchanged.
    expect(adminEmails()).toHaveLength(1);
    expect(adminNotifications.createForAllAdmins).toHaveBeenCalledWith(expect.objectContaining({ title: "Membership payment received" }));
  });
});

describe("2. guest buys a membership with a first class", () => {
  it("acknowledges the selected class (booked once they register) and sends nothing more when it is booked", async () => {
    const { reference } = await guestPurchase({
      firstSessionId: reformer.id,
      firstClassId: "Reformer Stretch",
      healthDeclarationAccepted: true,
    });
    await paid(reference);

    const [email] = customerEmails("gina@example.com");
    expect(email.subject).toBe("Your Sculpt LAB membership is confirmed — 5 Classes/Month");
    expect(email.html).toContain("Your selected first class:");
    expect(email.html).toContain("Reformer Stretch");
    expect(email.html).toContain("with Hope");
    expect(email.html).toContain("10:00–11:00 (WAT)");
    expect(email.html).toContain("It will be booked for you when you create your account");
    expect(email.html).not.toContain("Your first class is booked");
    expect(email.html).toContain(`/register?reference=${reference}`);

    // Registering books the first class; no second customer email.
    await authService.register({ fullName: "Gina Guest", email: "gina@example.com", password: "CorrectHorse1!", phone: "08011112222", bookingReference: reference });
    expect(fake.tables.booking.find((b: any) => b.paymentReference === `${reference}-FIRST-BOOKING`)?.bookingStatus).toBe("CONFIRMED");
    expect(customerEmails("gina@example.com")).toHaveLength(1);
  });

  it("a signed-in buyer's first class is booked at payment, and the email says so with a dashboard link", async () => {
    const { reference } = await membershipService.initiateNewMembershipPurchase({
      membershipId: fivePlan.id, fullName: "Mina Member", email: MEMBER.email, phone: "08000000000", userId: MEMBER.id,
      firstSessionId: reformer.id, firstClassId: "Reformer Stretch", healthDeclarationAccepted: true,
    });
    await paid(reference);

    const [email, ...more] = customerEmails(MEMBER.email);
    expect(more).toHaveLength(0);
    expect(email.html).toContain("Your first class is booked:");
    expect(email.html).toContain("https://sculptlab.test/dashboard");
    expect(email.html).not.toContain("/register?");
  });
});

describe("3. member renews", () => {
  it("one renewal confirmation with amount, reference and a dashboard link", async () => {
    memberHolds(fivePlan);
    const { reference } = await membershipService.initiateRenewal(MEMBER.id, fivePlan.id);
    await paid(reference);

    const [email, ...more] = customerEmails(MEMBER.email);
    expect(more).toHaveLength(0);
    expect(email.subject).toBe("Your Sculpt LAB membership renewal is confirmed — 5 Classes/Month");
    expect(email.html).toContain("Membership renewed, Mina Member!");
    expect(email.html).toMatch(/₦\s?90,000/);
    expect(email.html).toContain(reference);
    expect(email.html).toContain("https://sculptlab.test/dashboard");
    expect(email.html).not.toContain("/register?");
    expect(adminEmails()).toHaveLength(1);
  });
});

describe("4. member upgrades", () => {
  it("one upgrade confirmation naming the previous and new plans, with carried classes", async () => {
    memberHolds(fivePlan);
    const { reference } = await membershipService.initiateUpgrade(MEMBER.id, tenPlan.id);
    await paid(reference);

    const [email, ...more] = customerEmails(MEMBER.email);
    expect(more).toHaveLength(0);
    expect(email.subject).toBe("Your Sculpt LAB membership upgrade is confirmed — 10 Classes/Month");
    expect(email.html).toContain("Previous membership:</strong> 5 Classes/Month");
    expect(email.html).toContain("New membership:</strong> 10 Classes/Month");
    expect(email.html).toContain("carried over from your previous plan");
    expect(email.html).toContain(reference);
    expect(email.html).toContain("https://sculptlab.test/dashboard");
  });
});

describe("5. member buys Mat Pilates", () => {
  const buy = (user?: any, email = MEMBER.email) => {
    const req = request(app).post("/api/class-purchases/mat-pilates");
    if (user) req.set(auth(user));
    return req.send({ sessionId: matSession.id, fullName: user ? "Mina Member" : "Gina Guest", email, phone: "0801", healthDeclaration: { accepted: true } });
  };

  it("one class confirmation: Mat Pilates, session, instructor, ₦15,000, reference, My Bookings link; not a membership", async () => {
    const { reference } = (await buy(MEMBER)).body.data;
    await paid(reference);

    const [email, ...more] = customerEmails(MEMBER.email);
    expect(more).toHaveLength(0);
    expect(email.subject).toBe("Your Mat Pilates class is booked — Sculpt LAB");
    expect(email.html).toContain("Class:</strong> Mat Pilates");
    expect(email.html).toContain("Instructor:</strong> Betty");
    expect(email.html).toContain("10:00–11:00 (WAT)");
    expect(email.html).toMatch(/₦\s?15,000/);
    expect(email.html).toContain(reference);
    expect(email.html).toContain("Booking:</strong> Confirmed");
    expect(email.html).toContain("View My Bookings");
    expect(email.html).toContain("https://sculptlab.test/dashboard");
    expect(email.html.toLowerCase()).not.toContain("membership");
    expect(adminEmails()).toHaveLength(1);
  });

  it("a guest gets the confirmation with registration and login links (no verification)", async () => {
    const { reference } = (await buy(undefined, "gina@example.com")).body.data;
    await paid(reference);
    const [email] = customerEmails("gina@example.com");
    expect(email.subject).toBe("Your Mat Pilates class is booked — Sculpt LAB");
    expect(email.html).toContain(`href="https://sculptlab.test/register?reference=${reference}"`);
    expect(email.html).toContain(`href="https://sculptlab.test/login?reference=${reference}"`);
    expect(email.html).toContain("My Bookings");
    expect(email.html.toLowerCase()).not.toContain("verif");
    expect(email.html.toLowerCase()).not.toContain("membership");
  });

  it("no confirmation when the class could not be booked (paid, needs attention)", async () => {
    const { reference } = (await buy(MEMBER)).body.data;
    for (let i = 0; i < 5; i += 1) {
      fake.insert("booking", { sessionId: matSession.id, scheduleId: matSession.scheduleId, membershipId: fivePlan.id, amount: 0, paymentReference: `FULL-${i}`, paymentStatus: "PAID", paymentMethod: "OFFLINE", bookingStatus: "CONFIRMED" });
    }
    const response = await paid(reference);
    expect(response.headers.location).toContain("payment=review");
    expect(customerEmails(MEMBER.email)).toHaveLength(0);
    expect(adminEmails()).toHaveLength(1); // the admin still hears about the payment
  });
});

describe("never twice", () => {
  it("duplicate callbacks, a webhook and a later login don't resend the membership email", async () => {
    const { reference } = await guestPurchase();
    await paid(reference);
    await paid(reference);
    await membershipService.completeMembershipPurchase(reference); // the webhook's call
    expect(customerEmails("gina@example.com")).toHaveLength(1);

    await authService.register({ fullName: "Gina Guest", email: "gina@example.com", password: "CorrectHorse1!", phone: "0801", bookingReference: reference });
    expect(customerEmails("gina@example.com")).toHaveLength(1);
  });

  it("duplicate callbacks and webhooks don't resend the Mat Pilates email", async () => {
    const { reference } = (await request(app).post("/api/class-purchases/mat-pilates").set(auth(MEMBER))
      .send({ sessionId: matSession.id, fullName: "Mina", email: MEMBER.email, phone: "0801", healthDeclaration: { accepted: true } })).body.data;
    await paid(reference);
    await paid(reference);
    await classPurchaseService.completeClassPurchase(reference);
    expect(customerEmails(MEMBER.email)).toHaveLength(1);
  });

  it("the webhook alone (no callback) sends it once", async () => {
    const { reference } = await guestPurchase();
    await membershipService.completeMembershipPurchase(reference);
    await membershipService.completeMembershipPurchase(reference);
    expect(customerEmails("gina@example.com")).toHaveLength(1);
  });

  it("a failed send is released, so a retry sends it, still only once", async () => {
    const { reference } = await guestPurchase();
    sent.failNext = 1;
    await paid(reference);
    expect(customerEmails("gina@example.com")).toHaveLength(0);
    expect(fake.tables.membershipPurchase[0].customerEmailSentAt).toBeNull();

    await paid(reference); // e.g. a retried callback
    expect(customerEmails("gina@example.com")).toHaveLength(1);
    expect(fake.tables.membershipPurchase[0].customerEmailSentAt).toBeInstanceOf(Date);
    await paid(reference);
    expect(customerEmails("gina@example.com")).toHaveLength(1);
  });

  it("a purchase already handled before this change (marked by the migration) is never emailed again", async () => {
    const { reference } = await guestPurchase();
    fake.tables.membershipPurchase[0].customerEmailSentAt = new Date("2026-11-01T00:00:00Z");
    await paid(reference);
    expect(customerEmails("gina@example.com")).toHaveLength(0);
  });
});

describe("no customer email", () => {
  it("for an ordinary class booked with membership credits", async () => {
    memberHolds(fivePlan);
    const response = await request(app).post("/api/bookings/member-session").set(auth(MEMBER))
      .send({ classSessionId: reformer.id, bookingType: "GROUP", healthDeclaration: { accepted: true } });
    expect(response.status).toBe(201);
    expect(sent.emails).toHaveLength(0);
  });

  it("for a pending, failed or unverified payment", async () => {
    const pending = (await guestPurchase()).reference;
    expect(sent.emails).toHaveLength(0);

    paymish.verifyTransaction.mockResolvedValueOnce({ status: "success", data: { status: "FAILED", reference: pending } });
    await callback(pending);
    paymish.verifyTransaction.mockResolvedValueOnce({ status: "success", data: { status: "PENDING", reference: pending } });
    await callback(pending);
    paymish.verifyTransaction.mockResolvedValueOnce({ status: "success", data: { status: "COMPLETED", reference: "SOMEONE-ELSE" } });
    await callback(pending);

    expect(sent.emails).toHaveLength(0);
    expect(fake.tables.membershipPurchase[0]).toMatchObject({ paymentStatus: "PENDING", customerEmailSentAt: null });

    // Mat Pilates, unpaid.
    await request(app).post("/api/class-purchases/mat-pilates")
      .send({ sessionId: matSession.id, fullName: "Gina", email: "gina@example.com", phone: "0801", healthDeclaration: { accepted: true } });
    expect(sent.emails).toHaveLength(0);
  });
});
