/* eslint-disable @typescript-eslint/no-explicit-any -- loosely typed fake rows and HTTP bodies */
/**
 * Mat Pilates: a standalone paid GROUP class (ClassPurchase), through the
 * real app (routes, controllers, services, payment callback) over the
 * in-memory fake Prisma. Paymish is mocked: no network.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { createFakePrisma } from "../helpers/fake-prisma";

process.env.JWT_ACCESS_SECRET = "test-access-secret";
process.env.JWT_REFRESH_SECRET = "test-refresh-secret";
process.env.RESEND_API_KEY = "re_test_dummy";
process.env.FRONTEND_URL = "http://localhost:3000";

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
vi.mock("../../src/utils/mailer.js", () => ({
  sendPasswordResetEmail: vi.fn(async () => undefined),
  sendVerificationEmail: vi.fn(async () => undefined),
  sendPaymentConfirmationEmail: vi.fn(async () => undefined),
  sendAdminPaymentNotificationEmail: vi.fn(async () => undefined),
}));
vi.mock("../../src/admin/admin-notification.service.js", () => ({
  adminNotificationService: { createForAllAdmins: vi.fn(async () => ({ created: 0, pushSent: 0 })) },
}));

let app: any;
let tokenFor: (user: any) => string;
let classPurchaseService: any;
let bookingService: any;

const DAY = 86_400_000;
const ADMIN = { id: "admin_1", email: "admin@example.com", role: "ADMIN" };
const MEMBER = { id: "member_1", email: "mina@example.com", role: "MEMBER" };
const auth = (user: any) => ({ Authorization: `Bearer ${tokenFor(user)}` });
const utcDay = (offset: number) => {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) + offset * DAY);
};

let matPlan: any;
let groupPlan: any;
let privatePlan: any;
let matSession: any;
let otherSession: any;

function addSession(className: string, days = 3) {
  const schedule = fake.insert("schedule", {
    className,
    tutorName: "Betty",
    code: `S${fake.tables.schedule.length + 1}`,
    dayOfWeek: "MONDAY",
    startTime: "10:00",
    endTime: "11:00",
    capacity: 5,
    isActive: true,
  });
  return fake.insert("classSession", { scheduleId: schedule.id, sessionDate: utcDay(days), status: "OPEN" });
}

function fill(session: any, plan: any, count: number) {
  for (let i = 0; i < count; i += 1) {
    fake.insert("booking", {
      fullName: `Other ${i}`, email: `other${i}@example.com`, sessionId: session.id, scheduleId: session.scheduleId,
      membershipId: plan.id, amount: 0, paymentReference: `OTHER-${session.id}-${i}`,
      paymentStatus: "PAID", paymentMethod: "OFFLINE", bookingStatus: "CONFIRMED",
    });
  }
}

const body = (overrides: any = {}) => ({
  sessionId: matSession.id,
  fullName: "Ama Guest",
  email: "Ama@Example.com",
  phone: "08012345678",
  healthDeclaration: { accepted: true, notes: "Knee injury in 2024" },
  ...overrides,
});

const initiate = (overrides: any = {}, user?: any) => {
  const req = request(app).post("/api/class-purchases/mat-pilates");
  if (user) req.set(auth(user));
  return req.send(body(overrides));
};

const verified = (reference: string) =>
  paymish.verifyTransaction.mockResolvedValueOnce({ status: "success", data: { status: "COMPLETED", reference } });
const callback = (reference: string) => request(app).get(`/api/payments/callback?reference=${encodeURIComponent(reference)}`);
const purchaseFor = (reference: string) => fake.tables.classPurchase.find((row: any) => row.paymentReference === reference);
const bookingsFor = (sessionId: string) => fake.tables.booking.filter((row: any) => row.sessionId === sessionId && row.bookingStatus === "CONFIRMED");

beforeAll(async () => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  app = (await import("../../src/app.js")).default;
  classPurchaseService = (await import("../../src/class-purchase/class-purchase.service.js")).default;
  bookingService = (await import("../../src/booking/booking.service.js")).default;
  const { generateAccessToken } = await import("../../src/utils/jwt.js");
  tokenFor = (user) => generateAccessToken({ userId: user.id, email: user.email, role: user.role } as any);
}, 60_000);

beforeEach(() => {
  fake.reset();
  paymish.initializeTransaction.mockClear();
  paymish.verifyTransaction.mockReset();
  for (const user of [ADMIN, MEMBER]) {
    fake.insert("user", { ...user, fullName: user.id, phone: "08000000000", password: "x" });
  }
  matPlan = fake.insert("membership", { name: "Mat Pilates Class", slug: "mat-pilates-class", kind: "CLASS_PASS", type: "GROUP", price: 15000, period: "per class", classLimit: 1, duration: "Single", isActive: true, features: [] });
  groupPlan = fake.insert("membership", { name: "Group 8", slug: "group-8", type: "GROUP", price: 90000, period: "/month", classLimit: 8, duration: "Monthly", isActive: true, features: [] });
  privatePlan = fake.insert("membership", { name: "Private 4", slug: "private-4", type: "PRIVATE", price: 350000, period: "package", classLimit: 4, duration: "Package", isActive: true, features: [] });
  matSession = addSession("Mat Pilates");
  otherSession = addSession("Intermediate");
});

describe("buying a Mat Pilates class", () => {
  it("creates a PENDING ₦15,000 PAYMISH purchase for the selected session, priced by the backend", async () => {
    const response = await initiate({ amount: 1, price: 1 });

    expect(response.status, JSON.stringify(response.body)).toBe(201);
    const { reference, authorizationUrl, amount, validUntil, session } = response.body.data;
    expect(reference).toMatch(/^SL-MAT-\d+-[0-9a-f]{8}$/);
    expect(authorizationUrl).toBe(`https://pay.test/${reference}`);
    expect(amount).toBe(15000);
    expect(session).toMatchObject({ id: matSession.id, className: "Mat Pilates" });

    expect(paymish.initializeTransaction).toHaveBeenCalledWith({ email: "ama@example.com", amount: 15000, reference });

    const purchase = purchaseFor(reference);
    expect(purchase).toMatchObject({
      sessionId: matSession.id,
      membershipId: matPlan.id,
      className: "Mat Pilates",
      amount: 15000,
      currency: "NGN",
      paymentMethod: "PAYMISH",
      paymentStatus: "PENDING",
      email: "ama@example.com",
      userId: null,
      bookingId: null,
      healthDeclarationAccepted: true,
      healthDeclarationNotes: "Knee injury in 2024",
    });
    // One-month validity, by the same Monthly rule memberships use.
    expect(new Date(validUntil).getTime()).toBe(bookingService.calculateMembershipExpiry(purchase.validFrom, "Monthly", "/month").getTime());
    // No booking or membership until the payment is verified.
    expect(bookingsFor(matSession.id)).toHaveLength(0);
    expect(fake.tables.memberMembership).toHaveLength(0);
  });

  it("links a signed-in customer's account", async () => {
    const response = await initiate({ email: MEMBER.email }, MEMBER);
    expect(response.status).toBe(201);
    expect(purchaseFor(response.body.data.reference).userId).toBe(MEMBER.id);
  });

  it("validates the session, declaration and customer", async () => {
    const cases: [any, RegExp][] = [
      [{ sessionId: otherSession.id }, /not a Mat Pilates class/],
      [{ sessionId: "missing" }, /not found/],
      [{ healthDeclaration: { accepted: false } }, /Health Declaration/],
      [{ healthDeclaration: undefined }, /Health Declaration/],
      [{ email: "not-an-email" }, /valid email/],
      [{ phone: "" }, /required/],
    ];
    for (const [overrides, message] of cases) {
      const response = await initiate(overrides);
      expect(response.status, JSON.stringify(overrides)).toBe(400);
      expect(response.body.message).toMatch(message);
    }

    fill(matSession, groupPlan, 5);
    expect((await initiate()).body.message).toMatch(/full/);

    const soon = addSession("Mat Pilates", 0);
    fake.get("schedule", soon.scheduleId).startTime = "00:30";
    expect((await initiate({ sessionId: soon.id })).body.message).toMatch(/two hours/);

    fake.get("membership", matPlan.id).isActive = false;
    expect((await initiate({ sessionId: addSession("Mat Pilates").id })).body.message).toMatch(/not available/);
    expect(fake.tables.classPurchase).toHaveLength(0);
    expect(paymish.initializeTransaction).not.toHaveBeenCalled();
  });

  it("publishes the price and validity", async () => {
    const response = await request(app).get("/api/class-purchases/mat-pilates");
    expect(response.status).toBe(200);
    expect(response.body.data).toMatchObject({ className: "Mat Pilates", price: 15000, currency: "NGN", bookingType: "GROUP", validity: "1 month" });
  });
});

describe("completing a Mat Pilates payment", () => {
  it("a verified payment confirms exactly one GROUP booking for the selected session and marks the purchase PAID", async () => {
    const { reference } = (await initiate()).body.data;
    verified(reference);

    const response = await callback(reference);

    expect(response.status).toBe(302);
    expect(response.headers.location).toBe(`http://localhost:3000/confirmation?status=success&type=class&reference=${reference}`);
    const purchase = purchaseFor(reference);
    expect(purchase).toMatchObject({ paymentStatus: "PAID", bookingFailureReason: null });
    expect(purchase.paidAt).toBeInstanceOf(Date);
    const booking = fake.get("booking", purchase.bookingId);
    expect(booking).toMatchObject({
      sessionId: matSession.id,
      membershipId: matPlan.id,
      memberMembershipId: null,
      amount: 15000,
      paymentMethod: "PAYMISH",
      paymentStatus: "PAID",
      bookingStatus: "CONFIRMED",
      paymentReference: `${reference}-BOOKING`,
      classId: "Mat Pilates",
      email: "ama@example.com",
    });
    // The checkout declaration is kept with the booking.
    const form = fake.tables.healthSafetyForm.find((row: any) => row.bookingId === booking.id);
    expect(form).toMatchObject({ accepted: true, notes: "Knee injury in 2024" });
    // Never a membership, never a credit.
    expect(fake.tables.memberMembership).toHaveLength(0);

    const confirmation = await request(app).get(`/api/class-purchases/confirmation/${reference}`);
    expect(confirmation.body.data).toMatchObject({ paymentStatus: "PAID", bookingStatus: "CONFIRMED", needsAttention: false, amount: 15000 });
    expect(JSON.stringify(confirmation.body)).not.toContain("ama@example.com");
  });

  it("duplicate callbacks and a later webhook never create a second booking", async () => {
    const { reference } = (await initiate()).body.data;
    verified(reference);
    verified(reference);

    await callback(reference);
    await callback(reference);
    const again = await classPurchaseService.completeClassPurchase(reference); // the webhook's call

    expect(again).toMatchObject({ status: "CONFIRMED", newlyConfirmed: false, newlyPaid: false });
    expect(bookingsFor(matSession.id)).toHaveLength(1);
    expect(fake.tables.healthSafetyForm).toHaveLength(1);
  });

  it("a failed or unverified payment confirms nothing", async () => {
    const { reference } = (await initiate()).body.data;
    paymish.verifyTransaction.mockResolvedValueOnce({ status: "success", data: { status: "FAILED", reference } });

    const response = await callback(reference);

    expect(response.headers.location).toContain("payment=failed");
    expect(purchaseFor(reference)).toMatchObject({ paymentStatus: "PENDING", bookingId: null });
    expect(bookingsFor(matSession.id)).toHaveLength(0);
  });

  it("a verification for a different reference is refused", async () => {
    const { reference } = (await initiate()).body.data;
    paymish.verifyTransaction.mockResolvedValueOnce({ status: "success", data: { status: "COMPLETED", reference: "SL-MAT-OTHER" } });
    expect((await callback(reference)).headers.location).toContain("payment=failed");
    expect(purchaseFor(reference).paymentStatus).toBe("PENDING");
  });

  it("if the session filled up meanwhile: payment recorded, no booking, flagged for an admin", async () => {
    const { reference } = (await initiate()).body.data;
    fill(matSession, groupPlan, 5);
    verified(reference);

    const response = await callback(reference);

    expect(response.headers.location).toBe(`http://localhost:3000/confirmation?payment=review&type=class&reference=${reference}`);
    expect(purchaseFor(reference)).toMatchObject({ paymentStatus: "PAID", bookingId: null, bookingFailureReason: "This group session is full." });
    expect(bookingsFor(matSession.id)).toHaveLength(5);
    const confirmation = await request(app).get(`/api/class-purchases/confirmation/${reference}`);
    expect(confirmation.body.data).toMatchObject({ needsAttention: true, bookingStatus: null });
  });

  it("a second purchase for the same person and session never books them twice", async () => {
    const first = (await initiate()).body.data.reference;
    const second = (await initiate()).body.data.reference;
    verified(first);
    await callback(first);
    verified(second);
    await callback(second);

    expect(bookingsFor(matSession.id)).toHaveLength(1);
    expect(purchaseFor(second)).toMatchObject({ paymentStatus: "PAID", bookingId: null });
    expect(purchaseFor(second).bookingFailureReason).toMatch(/already booked/);
    // And a new purchase for that session is refused up front.
    expect((await initiate()).body.message).toMatch(/already booked/);
  });

  it("counts toward the session's group capacity", async () => {
    fill(matSession, groupPlan, 4);
    const { reference } = (await initiate()).body.data;
    verified(reference);
    await callback(reference);
    expect(bookingsFor(matSession.id)).toHaveLength(5);
    expect((await initiate({ email: "late@example.com" })).body.message).toMatch(/full/);
  });
});

describe("Mat Pilates can't be paid for any other way", () => {
  function memberWith(plan: any, credits = 5) {
    return fake.insert("memberMembership", {
      userId: MEMBER.id, membershipId: plan.id, status: "ACTIVE", startDate: utcDay(-1), expiryDate: utcDay(29), creditsTotal: credits, creditsUsed: 0,
    });
  }
  const memberBooks = (sessionId: string, bookingType: string) =>
    request(app).post("/api/bookings/member-session").set(auth(MEMBER))
      .send({ classSessionId: sessionId, bookingType, healthDeclaration: { accepted: true } });

  it("a GROUP membership credit can't book Mat Pilates (and none is used)", async () => {
    const row = memberWith(groupPlan);
    const response = await memberBooks(matSession.id, "GROUP");
    expect(response.status).toBe(400);
    expect(response.body.message).toMatch(/Mat Pilates is booked and paid for per class/);
    expect(fake.get("memberMembership", row.id).creditsUsed).toBe(0);
    expect(bookingsFor(matSession.id)).toHaveLength(0);

    // The same credit still books an ordinary class.
    expect((await memberBooks(otherSession.id, "GROUP")).status).toBe(201);
    expect(fake.get("memberMembership", row.id).creditsUsed).toBe(1);
  });

  it("a PRIVATE membership can't book Mat Pilates", async () => {
    const row = memberWith(privatePlan);
    const response = await memberBooks(matSession.id, "PRIVATE");
    expect(response.status).toBe(400);
    expect(fake.get("memberMembership", row.id).creditsUsed).toBe(0);
  });

  it("a Mat Pilates purchase covers only its own session", async () => {
    const response = await initiate({ sessionId: otherSession.id });
    expect(response.status).toBe(400);
    expect(response.body.message).toMatch(/not a Mat Pilates class/);
  });

  it("is not a membership: not listed, not purchasable, renewable or assignable as one", async () => {
    const listed = (await request(app).get("/api/memberships")).body;
    const plans = listed.data ?? listed.memberships ?? listed;
    expect(JSON.stringify(plans)).not.toContain("mat-pilates-class");
    expect((await request(app).get(`/api/memberships/${matPlan.id}`)).status).toBe(404);

    const bought = await request(app).post("/api/memberships/purchase")
      .send({ membershipId: matPlan.id, fullName: "Ama", email: "ama@example.com", phone: "0801" });
    expect(bought.status).toBe(400);
    expect(bought.body.message).toMatch(/standalone class, not a membership/);
    expect(fake.tables.membershipPurchase).toHaveLength(0);
  });

  it("a membership's first class can't be a Mat Pilates session", async () => {
    const response = await request(app).post("/api/memberships/purchase")
      .send({ membershipId: groupPlan.id, fullName: "Ama", email: "ama@example.com", phone: "0801", firstSessionId: matSession.id, healthDeclaration: { accepted: true } });
    expect(response.status).toBe(400);
    expect(response.body.message).toMatch(/Mat Pilates/);
  });

  it("admin: a member's credit can't be used for Mat Pilates; offline records use the Mat rate only", async () => {
    memberWith(groupPlan);
    const add = (sessionId: string, payload: any) =>
      request(app).post(`/api/admin/sessions/${sessionId}/members`).set(auth(ADMIN)).send({ userId: MEMBER.id, ...payload });

    expect((await add(matSession.id, { mode: "USE_CREDIT", bookingType: "GROUP" })).body.message).toMatch(/per class/);
    expect((await add(matSession.id, { mode: "PAID_OFFLINE", ratePlanId: groupPlan.id })).body.message).toMatch(/Mat Pilates class rate/);
    expect((await add(otherSession.id, { mode: "PAID_OFFLINE", ratePlanId: matPlan.id })).body.message).toMatch(/only be used for Mat Pilates/);
    expect(bookingsFor(matSession.id)).toHaveLength(0);

    const recorded = await add(matSession.id, { mode: "PAID_OFFLINE", ratePlanId: matPlan.id });
    expect(recorded.status, JSON.stringify(recorded.body)).toBe(201);
    expect(bookingsFor(matSession.id)).toHaveLength(1);
  });
});

describe("admin Payments and Bookings", () => {
  it("the purchase is one ₦15,000 PAYMISH transaction; its booking is in Bookings, not counted again", async () => {
    const { reference } = (await initiate()).body.data;
    verified(reference);
    await callback(reference);
    const purchase = purchaseFor(reference);

    const payments = (await request(app).get("/api/admin/payments").set(auth(ADMIN))).body;
    const rows = payments.data.filter((item: any) => item.paymentReference?.startsWith(reference));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      recordType: "CLASS_PURCHASE",
      className: "Mat Pilates",
      amount: 15000,
      paymentMethod: "PAYMISH",
      paymentStatus: "PAID",
      paymentReference: reference,
      session: { id: matSession.id, className: "Mat Pilates" },
      booking: { id: purchase.bookingId, bookingStatus: "CONFIRMED" },
      bookingFailureReason: null,
    });
    expect(payments.data.some((item: any) => item.recordType === "MEMBERSHIP_PURCHASE")).toBe(false);
    expect(payments.summary).toMatchObject({ classPurchases: 1, bookingPayments: 0, paidAmount: 15000 });

    const bookings = (await request(app).get("/api/admin/bookings").set(auth(ADMIN))).body.data;
    const booking = bookings.find((item: any) => item.id === purchase.bookingId);
    expect(booking.classPurchase).toMatchObject({ paymentReference: reference, amount: 15000, className: "Mat Pilates" });
  });

  it("a pending purchase shows as PENDING and adds no revenue", async () => {
    const { reference } = (await initiate()).body.data;
    const payments = (await request(app).get("/api/admin/payments").set(auth(ADMIN))).body;
    expect(payments.data.find((item: any) => item.paymentReference === reference)).toMatchObject({ paymentStatus: "PENDING", booking: null });
    expect(payments.summary.paidAmount).toBe(0);
  });
});
