/* eslint-disable @typescript-eslint/no-explicit-any -- loosely typed fake rows and HTTP bodies */
/**
 * Guest Mat Pilates: pay as a guest, return to the confirmation page,
 * Continue -> register (with the Mat Pilates reference) -> log in, and the
 * booking is in My Bookings. Sculpt LAB's normal registration and login:
 * registration doesn't sign in, and there is no email verification.
 *
 * Linking only ever moves the existing purchase/booking/health form to
 * the account (never creates or confirms anything), only PAID purchases
 * with no account, once.
 *
 * Real app over the in-memory fake Prisma; Paymish mocked.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { createFakePrisma } from "../helpers/fake-prisma";

process.env.JWT_ACCESS_SECRET = "test-access-secret";
process.env.JWT_REFRESH_SECRET = "test-refresh-secret";
process.env.RESEND_API_KEY = "re_test_dummy";
process.env.FRONTEND_URL = "https://sculptlab.test";

const fake = createFakePrisma();
vi.mock("../../src/config/prisma.js", () => ({ default: fake.prisma }));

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
const mailer = vi.hoisted(() => ({ sendVerificationEmail: vi.fn(async () => undefined) }));
vi.mock("../../src/utils/mailer.js", () => ({
  sendPasswordResetEmail: vi.fn(async () => undefined),
  sendVerificationEmail: mailer.sendVerificationEmail,
  sendPaymentConfirmationEmail: vi.fn(async () => undefined),
  sendAdminPaymentNotificationEmail: vi.fn(async () => undefined),
  sendMembershipConfirmationEmail: vi.fn(async () => undefined),
  sendClassPurchaseConfirmationEmail: vi.fn(async () => undefined),
}));
vi.mock("../../src/admin/admin-notification.service.js", () => ({
  adminNotificationService: { createForAllAdmins: vi.fn(async () => ({ created: 0, pushSent: 0 })) },
}));

let app: any;
let membershipService: any;

const DAY = 86_400_000;
const GUEST_EMAIL = "gina@example.com";
const PASSWORD = "CorrectHorse1!";
const utcDay = (offset: number) => {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) + offset * DAY);
};

let groupPlan: any;

function addSession(className: string, days = 4) {
  const schedule = fake.insert("schedule", {
    className, tutorName: "Betty", code: `S-${fake.tables.schedule.length + 1}`, dayOfWeek: "MONDAY",
    startTime: "10:00", endTime: "11:00", capacity: 5, isActive: true,
  });
  return fake.insert("classSession", { scheduleId: schedule.id, sessionDate: utcDay(days), status: "OPEN" });
}

/** A guest buys Mat Pilates and pays: the real initiate + Paymish callback. */
async function guestBuys(email = GUEST_EMAIL, session = addSession("Mat Pilates"), { fullBeforePayment = false } = {}) {
  const started = await request(app).post("/api/class-purchases/mat-pilates")
    .send({ sessionId: session.id, fullName: "Gina Guest", email, phone: "0801", healthDeclaration: { accepted: true, notes: "none" } });
  expect(started.status, JSON.stringify(started.body)).toBe(201);
  const reference = started.body.data.reference;
  if (fullBeforePayment) {
    for (let i = 0; i < 5; i += 1) {
      fake.insert("booking", { sessionId: session.id, scheduleId: session.scheduleId, membershipId: groupPlan.id, amount: 0, paymentReference: `FULL-${session.id}-${i}`, paymentStatus: "PAID", paymentMethod: "OFFLINE", bookingStatus: "CONFIRMED" });
    }
  }
  paymish.verifyTransaction.mockResolvedValueOnce({ status: "success", data: { status: "COMPLETED", reference } });
  const returned = await request(app).get(`/api/payments/callback?reference=${reference}`);
  return { purchase: fake.tables.classPurchase.find((p: any) => p.paymentReference === reference), returned };
}

const register = (email = GUEST_EMAIL, bookingReference?: string) =>
  request(app).post("/api/auth/register").send({
    fullName: "Gina Guest", email, phone: "0801", password: PASSWORD, confirmPassword: PASSWORD,
    ...(bookingReference ? { bookingReference } : {}),
  });
const login = (email = GUEST_EMAIL) => request(app).post("/api/auth/login").send({ email, password: PASSWORD });
const cookiesOf = (response: any) => (response.headers["set-cookie"] ?? []) as string[];
const myBookings = async (loggedIn: any) =>
  (await request(app).get("/api/bookings/my").set("Cookie", cookiesOf(loggedIn))).body.data.bookings;
const purchase = (id: string) => fake.get("classPurchase", id);

/** What linking may not change. */
const unchanged = (row: any) => ({
  amount: row.amount, paymentStatus: row.paymentStatus, paymentReference: row.paymentReference,
  paymentMethod: row.paymentMethod, bookingId: row.bookingId, bookingFailureReason: row.bookingFailureReason,
});

beforeAll(async () => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  app = (await import("../../src/app.js")).default;
  membershipService = (await import("../../src/membership/membership.service.js")).default;
}, 60_000);

beforeEach(() => {
  fake.reset();
  paymish.verifyTransaction.mockReset();
  mailer.sendVerificationEmail.mockClear();
  groupPlan = fake.insert("membership", { name: "Group 8", slug: "group-8", type: "GROUP", price: 90000, period: "/month", classLimit: 8, duration: "Monthly", isActive: true, features: [] });
  fake.insert("membership", { name: "Mat Pilates Class", slug: "mat-pilates-class", kind: "CLASS_PASS", type: "GROUP", price: 15000, period: "per class", classLimit: 1, duration: "Single", isActive: true, features: [] });
});

describe("guest pays, Continues to register, logs in, sees the booking", () => {
  it("1-5: confirmation page, registration with the Mat Pilates reference (no sign-in), normal login, My Bookings", async () => {
    const { purchase: bought, returned } = await guestBuys();
    // 1. Back on the existing confirmation page.
    expect(returned.status).toBe(302);
    expect(returned.headers.location).toBe(`https://sculptlab.test/confirmation?status=success&type=class&reference=${bought.paymentReference}`);
    const before = unchanged(bought);

    // 2-3. Continue -> register with the reference: the existing response, not signed in.
    const registered = await register(GUEST_EMAIL, bought.paymentReference);
    expect(registered.status, JSON.stringify(registered.body)).toBe(201);
    expect(registered.body.success).toBe(true);
    expect(cookiesOf(registered).some((c) => c.startsWith("accessToken="))).toBe(false);
    const userId = registered.body.data.user.id;
    // The booking is already the account's; nothing else changed or was created.
    expect(purchase(bought.id).userId).toBe(userId);
    expect(unchanged(purchase(bought.id))).toEqual(before);
    expect(fake.get("booking", bought.bookingId)).toMatchObject({ userId, bookingStatus: "CONFIRMED", paymentStatus: "PAID", amount: 15000 });
    expect(fake.tables.healthSafetyForm.filter((f: any) => f.bookingId === bought.bookingId)).toHaveLength(1);
    expect(fake.tables.healthSafetyForm.find((f: any) => f.bookingId === bought.bookingId).userId).toBe(userId);

    // 4-5. Normal login, then My Bookings.
    const loggedIn = await login();
    expect(loggedIn.status).toBe(200);
    const mine = await myBookings(loggedIn);
    expect(mine.map((b: any) => b.id)).toEqual([bought.bookingId]);
    expect(mine[0]).toMatchObject({ className: "Mat Pilates", bookingStatus: "CONFIRMED" });

    // No email verification anywhere.
    expect(mailer.sendVerificationEmail).not.toHaveBeenCalled();
  });

  it("the Mat Pilates booking's own reference also works at registration", async () => {
    const { purchase: bought } = await guestBuys();
    const registered = await register(GUEST_EMAIL, `${bought.paymentReference}-BOOKING`);
    expect(registered.status, JSON.stringify(registered.body)).toBe(201);
    expect(purchase(bought.id).userId).toBe(registered.body.data.user.id);
  });

  it("registering without a reference links it too", async () => {
    const { purchase: bought } = await guestBuys();
    const registered = await register(GUEST_EMAIL);
    expect(registered.status).toBe(201);
    expect(purchase(bought.id).userId).toBe(registered.body.data.user.id);
  });
});

describe("existing customers", () => {
  it("6-7: an existing customer who bought as a guest sees it after logging in; repeated logins create nothing", async () => {
    const registered = await register(); // account existed before the purchase
    const userId = registered.body.data.user.id;
    const { purchase: bought } = await guestBuys();
    expect(purchase(bought.id).userId).toBeNull();
    const bookingsBefore = fake.tables.booking.length;

    const first = await login();
    expect(purchase(bought.id).userId).toBe(userId);
    expect((await myBookings(first)).map((b: any) => b.id)).toEqual([bought.bookingId]);

    await login();
    const third = await login();
    expect(fake.tables.booking.length).toBe(bookingsBefore);
    expect(fake.tables.classPurchase).toHaveLength(1);
    expect(fake.tables.healthSafetyForm.filter((f: any) => f.bookingId === bought.bookingId)).toHaveLength(1);
    expect((await myBookings(third)).map((b: any) => b.id)).toEqual([bought.bookingId]);
  });
});

describe("references that can't be used", () => {
  it("8: an unknown reference is refused as before; an unpaid Mat Pilates reference is refused", async () => {
    const unknown = await register(GUEST_EMAIL, "SL-MAT-DOES-NOT-EXIST");
    expect(unknown.status).toBe(400);
    expect(unknown.body.message).toBe("No booking or membership purchase was found for this reference.");

    const session = addSession("Mat Pilates");
    const pending = (await request(app).post("/api/class-purchases/mat-pilates")
      .send({ sessionId: session.id, fullName: "Gina", email: GUEST_EMAIL, phone: "0801", healthDeclaration: { accepted: true } })).body.data.reference;
    const unpaid = await register(GUEST_EMAIL, pending);
    expect(unpaid.status).toBe(400);
    expect(unpaid.body.message).toBe("This Mat Pilates purchase has not been paid for.");
    expect(fake.tables.user).toHaveLength(0);
  });

  it("9: a Mat Pilates reference with a different registration email is refused; nothing is linked", async () => {
    const { purchase: bought } = await guestBuys();
    const response = await register("someone-else@example.com", bought.paymentReference);
    expect(response.status).toBe(400);
    expect(response.body.message).toBe("The Mat Pilates purchase email does not match your registration email.");
    expect(fake.tables.user).toHaveLength(0);
    expect(purchase(bought.id).userId).toBeNull();
  });

  it("a purchase that already belongs to an account is never moved", async () => {
    const owner = fake.insert("user", { email: "owner@example.com", fullName: "Owner", role: "MEMBER", password: "x" });
    const { purchase: bought } = await guestBuys();
    fake.get("classPurchase", bought.id).userId = owner.id;
    fake.get("booking", bought.bookingId).userId = owner.id;

    const response = await register(GUEST_EMAIL, bought.paymentReference);
    expect(response.status).toBe(400);
    expect(response.body.message).toBe("This Mat Pilates purchase is already attached to an account. Please log in.");

    await register(GUEST_EMAIL); // without the reference
    await login();
    expect(purchase(bought.id).userId).toBe(owner.id);
    expect(fake.get("booking", bought.bookingId).userId).toBe(owner.id);
  });

  it("someone else's purchase (another email) is never linked", async () => {
    const { purchase: theirs } = await guestBuys("otto@example.com");
    await register();
    await login();
    expect(purchase(theirs.id).userId).toBeNull();
  });
});

describe("what is linked", () => {
  it("a paid purchase awaiting admin review is linked as it is: no booking created or confirmed", async () => {
    const { purchase: bought } = await guestBuys(GUEST_EMAIL, addSession("Mat Pilates"), { fullBeforePayment: true });
    expect(bought).toMatchObject({ paymentStatus: "PAID", bookingId: null, bookingFailureReason: "This group session is full." });
    const before = unchanged(bought);
    const bookingsBefore = fake.tables.booking.length;

    const registered = await register(GUEST_EMAIL, bought.paymentReference);

    expect(registered.status).toBe(201);
    expect(purchase(bought.id).userId).toBe(registered.body.data.user.id);
    expect(unchanged(purchase(bought.id))).toEqual(before);
    expect(fake.tables.booking.length).toBe(bookingsBefore);
  });

  it("every paid guest purchase for the email (any letter case) is linked; unpaid ones are not", async () => {
    const { purchase: first } = await guestBuys(GUEST_EMAIL, addSession("Mat Pilates", 4));
    const { purchase: second } = await guestBuys("Gina@Example.com", addSession("Mat Pilates", 5));
    const session = addSession("Mat Pilates", 6);
    await request(app).post("/api/class-purchases/mat-pilates")
      .send({ sessionId: session.id, fullName: "Gina", email: GUEST_EMAIL, phone: "0801", healthDeclaration: { accepted: true } });

    await register();
    const loggedIn = await login();

    expect((await myBookings(loggedIn)).map((b: any) => b.id).sort()).toEqual([first.bookingId, second.bookingId].sort());
    expect(fake.tables.classPurchase.find((p: any) => p.paymentStatus === "PENDING").userId).toBeNull();
  });
});

describe("existing registration flows are unchanged", () => {
  it("10: membership-only registration with its reference", async () => {
    const { reference } = await membershipService.initiateNewMembershipPurchase({
      membershipId: groupPlan.id, fullName: "Gina Guest", email: GUEST_EMAIL, phone: "0801", userId: null,
    });
    await membershipService.completeMembershipPurchase(reference);

    const registered = await register(GUEST_EMAIL, reference);

    expect(registered.status, JSON.stringify(registered.body)).toBe(201);
    const userId = registered.body.data.user.id;
    expect(fake.tables.membershipPurchase[0]).toMatchObject({ userId, paymentStatus: "PAID" });
    expect(fake.tables.memberMembership[0].userId).toBe(userId);
  });

  it("11: membership plus first class registration books the first class", async () => {
    const session = addSession("Reformer");
    const { reference } = await membershipService.initiateNewMembershipPurchase({
      membershipId: groupPlan.id, fullName: "Gina Guest", email: GUEST_EMAIL, phone: "0801", userId: null,
      firstSessionId: session.id, firstClassId: "Reformer", healthDeclarationAccepted: true,
    });
    await membershipService.completeMembershipPurchase(reference);

    const registered = await register(GUEST_EMAIL, reference);

    expect(registered.status, JSON.stringify(registered.body)).toBe(201);
    const first = fake.tables.booking.find((b: any) => b.paymentReference === `${reference}-FIRST-BOOKING`);
    expect(first).toMatchObject({ userId: registered.body.data.user.id, bookingStatus: "CONFIRMED", classNameAtBooking: "Reformer" });
  });

  it("an unrelated (membership) reference with the wrong email is refused exactly as before", async () => {
    const { reference } = await membershipService.initiateNewMembershipPurchase({
      membershipId: groupPlan.id, fullName: "Gina Guest", email: GUEST_EMAIL, phone: "0801", userId: null,
    });
    await membershipService.completeMembershipPurchase(reference);
    const response = await register("someone-else@example.com", reference);
    expect(response.status).toBe(400);
    expect(response.body.message).toBe("The membership purchase email does not match your registration email.");
  });
});
