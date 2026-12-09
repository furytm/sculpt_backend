/* eslint-disable @typescript-eslint/no-explicit-any -- loosely typed fake rows and HTTP bodies */
/**
 * GET /api/admin/payments: the admin Payments page's source of truth.
 *
 * Every membership purchase (any method, type or status, as stored) and
 * every booking with its own charge; membership-credit bookings are not
 * payments. Also: no admin response carries a password hash.
 *
 * Through the real app (auth, routes, controllers, services) over the
 * in-memory fake Prisma.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { createFakePrisma } from "../helpers/fake-prisma";

process.env.JWT_ACCESS_SECRET = "test-access-secret";
process.env.JWT_REFRESH_SECRET = "test-refresh-secret";
process.env.RESEND_API_KEY = "re_test_dummy";
process.env.EMAIL_FROM = "noreply@sculpt.test";
process.env.FRONTEND_URL = "http://localhost:3000";

const fake = createFakePrisma();
vi.mock("../../src/config/prisma.js", () => ({ default: fake.prisma }));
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
let membershipService: any;

const DAY = 86_400_000;
const PASSWORD_HASH = "$2a$10$SECRET-HASH-must-never-leave-the-server";
const ADMIN = { id: "admin_1", email: "admin@example.com", role: "ADMIN" };
const KASHISH = { id: "cmx4za2xw007nr435qnjlgfsh", email: "kashishkhurana01@gmail.com", role: "MEMBER" };
const OTHER = { id: "member_2", email: "otto@example.com", role: "MEMBER" };

const auth = (user: any) => ({ Authorization: `Bearer ${tokenFor(user)}` });
const utcDay = (offset: number) => {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) + offset * DAY);
};

let fivePlan: any;
let bigPlan: any;
let session: any;

function addSession(days = 3) {
  const schedule = fake.insert("schedule", {
    className: "Reformer",
    tutorName: "Tess",
    code: `S${fake.tables.schedule.length + 1}`,
    dayOfWeek: "MONDAY",
    startTime: "10:00",
    endTime: "11:00",
    capacity: 5,
    isActive: true,
  });
  return fake.insert("classSession", { scheduleId: schedule.id, sessionDate: utcDay(days), status: "OPEN" });
}

function addPurchase(overrides: any = {}) {
  return fake.insert("membershipPurchase", {
    userId: OTHER.id,
    fullName: "Otto Other",
    email: OTHER.email,
    phone: "08011111111",
    membershipId: fivePlan.id,
    type: "NEW",
    amount: 90000,
    paymentMethod: "PAYMISH",
    paymentStatus: "PAID",
    paymentReference: `SL-${Date.now()}-${fake.tables.membershipPurchase.length}`,
    carriedCredits: 0,
    healthDeclarationAccepted: false,
    ...overrides,
  });
}

function addBooking(overrides: any = {}) {
  return fake.insert("booking", {
    fullName: "Someone",
    email: `someone${fake.tables.booking.length}@example.com`,
    phone: "08022222222",
    sessionId: session.id,
    scheduleId: session.scheduleId,
    membershipId: fivePlan.id,
    amount: 0,
    paymentReference: `SL-BOOK-${fake.tables.booking.length}`,
    paymentStatus: "PAID",
    paymentMethod: "OFFLINE",
    bookingStatus: "CONFIRMED",
    ...overrides,
  });
}

/** Kashish's real records: a Paymish purchase and a later credit booking. */
function kashish() {
  const purchase = addPurchase({
    id: "cmx4z3ztn0078r4356pyilckb",
    userId: KASHISH.id,
    fullName: "Kashish Khurana",
    email: KASHISH.email,
    paymentReference: "SL-1796146264851-2591d352",
    amount: 90000,
  });
  const membership = fake.insert("memberMembership", {
    id: "cmx4z7ken007er4354m59k253",
    userId: KASHISH.id,
    membershipPurchaseId: purchase.id,
    membershipId: fivePlan.id,
    status: "ACTIVE",
    startDate: utcDay(-1),
    expiryDate: utcDay(29),
    creditsTotal: 5,
    creditsUsed: 1,
  });
  const booking = addBooking({
    id: "cmx4zfgcx007zr4353eisx3ba",
    userId: KASHISH.id,
    fullName: "Kashish Khurana",
    email: KASHISH.email,
    paymentReference: "SL-1796146799502-30ace7ec",
    amount: 0,
    paymentMethod: "OFFLINE",
    memberMembershipId: membership.id,
  });
  return { purchase, membership, booking };
}

const payments = async () => {
  const response = await request(app).get("/api/admin/payments").set(auth(ADMIN));
  expect(response.status, JSON.stringify(response.body)).toBe(200);
  return response.body;
};

beforeAll(async () => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, text: async () => "", json: async () => ({ id: "email_1" }) })));
  app = (await import("../../src/app.js")).default;
  membershipService = (await import("../../src/membership/membership.service.js")).default;
  const { generateAccessToken } = await import("../../src/utils/jwt.js");
  tokenFor = (user) => generateAccessToken({ userId: user.id, email: user.email, role: user.role } as any);
}, 60_000);

afterAll(() => {
  vi.unstubAllGlobals();
});

beforeEach(() => {
  fake.reset();
  for (const user of [ADMIN, KASHISH, OTHER]) {
    fake.insert("user", { ...user, fullName: user.id, phone: "08000000000", password: PASSWORD_HASH });
  }
  fivePlan = fake.insert("membership", { name: "5 Classes/Month", slug: "five", type: "GROUP", price: 90000, period: "/month", classLimit: 5, duration: "Monthly", isActive: true, features: [] });
  bigPlan = fake.insert("membership", { name: "10 Classes/Month", slug: "ten", type: "GROUP", price: 150000, period: "/month", classLimit: 10, duration: "Monthly", isActive: true, features: [] });
  session = addSession();
});

describe("GET /api/admin/payments", () => {
  it("is admin only", async () => {
    expect((await request(app).get("/api/admin/payments")).status).toBe(401);
    expect((await request(app).get("/api/admin/payments").set(auth(OTHER))).status).toBe(403);
  });

  it("Kashish: her ₦90,000 Paymish purchase appears under its own reference; her credit booking does not", async () => {
    const { purchase, booking } = kashish();

    const body = await payments();

    const rows = body.data.filter((item: any) => item.email === KASHISH.email);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: purchase.id,
      recordType: "MEMBERSHIP_PURCHASE",
      fullName: "Kashish Khurana",
      purchaseType: "NEW",
      amount: 90000,
      paymentMethod: "PAYMISH",
      paymentStatus: "PAID",
      paymentReference: "SL-1796146264851-2591d352",
      membership: { id: fivePlan.id, name: "5 Classes/Month" },
      memberMembership: { id: "cmx4z7ken007er4354m59k253", status: "ACTIVE" },
    });
    // The booking's reference is never mistaken for the purchase's.
    expect(body.data.some((item: any) => item.id === booking.id)).toBe(false);
    expect(body.data.some((item: any) => item.paymentReference === "SL-1796146799502-30ace7ec")).toBe(false);
    expect(body.summary).toMatchObject({ membershipPurchases: 1, bookingPayments: 0, paidCount: 1, paidAmount: 90000 });
  });

  it("returns every membership purchase with its stored method, type and status", async () => {
    const paymishNew = addPurchase({ paymentMethod: "PAYMISH", type: "NEW", paymentStatus: "PAID" });
    const offlineNew = addPurchase({ paymentMethod: "OFFLINE", type: "NEW", paymentStatus: "PAID" });
    const renewal = addPurchase({ type: "RENEWAL", paymentStatus: "PAID" });
    const upgrade = addPurchase({ type: "UPGRADE", membershipId: bigPlan.id, amount: 150000, paymentStatus: "PAID", carriedCredits: 3 });
    const pending = addPurchase({ paymentMethod: "PAYMISH", paymentStatus: "PENDING" });
    const failed = addPurchase({ paymentMethod: "OFFLINE", paymentStatus: "FAILED", paymentRejectionReason: "Transfer not found." });

    const body = await payments();
    const byId = Object.fromEntries(body.data.map((item: any) => [item.id, item]));

    expect(byId[paymishNew.id]).toMatchObject({ recordType: "MEMBERSHIP_PURCHASE", paymentMethod: "PAYMISH", purchaseType: "NEW", paymentStatus: "PAID" });
    expect(byId[offlineNew.id]).toMatchObject({ paymentMethod: "OFFLINE", purchaseType: "NEW", paymentStatus: "PAID" });
    expect(byId[renewal.id]).toMatchObject({ purchaseType: "RENEWAL", paymentStatus: "PAID" });
    expect(byId[upgrade.id]).toMatchObject({ purchaseType: "UPGRADE", amount: 150000, membership: { name: "10 Classes/Month" } });
    expect(byId[pending.id]).toMatchObject({ paymentMethod: "PAYMISH", paymentStatus: "PENDING" });
    expect(byId[failed.id]).toMatchObject({ paymentStatus: "FAILED", paymentRejectionReason: "Transfer not found." });
    // Revenue counts PAID only.
    expect(body.summary).toMatchObject({ membershipPurchases: 6, paidCount: 4, paidAmount: 90000 * 3 + 150000 });
  });

  it("includes the purchase's selected first class and customer details", async () => {
    const purchase = addPurchase({ firstSessionId: session.id, firstClassId: "Reformer", phone: "08033333333" });
    const [row] = (await payments()).data;
    expect(row).toMatchObject({
      id: purchase.id,
      fullName: "Otto Other",
      email: OTHER.email,
      phone: "08033333333",
      firstClassId: "Reformer",
      firstSession: { id: session.id, className: "Reformer", startTime: "10:00", endTime: "11:00", tutorName: "Tess", status: "OPEN" },
    });
    expect(row.createdAt).toBeTruthy();
    expect(row.updatedAt).toBeTruthy();
  });

  it("leaves out membership-credit bookings (member bookings and first classes), so they never count as revenue", async () => {
    const { membership } = kashish();
    addBooking({ userId: KASHISH.id, memberMembershipId: membership.id, amount: 0, paymentReference: "SL-1-FIRST-BOOKING" });
    addBooking({ userId: KASHISH.id, memberMembershipId: membership.id, amount: 0, paymentMethod: "PAYMISH" });

    const body = await payments();

    expect(body.data.filter((item: any) => item.recordType === "BOOKING_PAYMENT")).toHaveLength(0);
    expect(body.summary).toMatchObject({ bookingPayments: 0, paidAmount: 90000 });
  });

  it("includes genuine booking payments: a paid class (even once a membership exists for it) and admin offline payments", async () => {
    const membership = fake.insert("memberMembership", { userId: OTHER.id, membershipId: fivePlan.id, status: "ACTIVE", creditsTotal: 5, creditsUsed: 1 });
    // A guest paid for the class itself; its membership was created on confirmation.
    const paidClass = addBooking({ userId: OTHER.id, amount: 15000, paymentMethod: "PAYMISH", memberMembershipId: membership.id, paymentReference: "SL-CLASS-1" });
    // Admin: offline-paid member booking and offline attendee (no membership).
    const offlinePaid = addBooking({ userId: OTHER.id, amount: 8000, paymentMethod: "OFFLINE", memberMembershipId: null });
    const pendingOffline = addBooking({ amount: 15000, paymentMethod: "OFFLINE", paymentStatus: "PENDING", bookingStatus: "PENDING" });

    const body = await payments();
    const byId = Object.fromEntries(body.data.map((item: any) => [item.id, item]));

    expect(byId[paidClass.id]).toMatchObject({
      recordType: "BOOKING_PAYMENT",
      amount: 15000,
      paymentMethod: "PAYMISH",
      paymentStatus: "PAID",
      bookingStatus: "CONFIRMED",
      paymentReference: "SL-CLASS-1",
      session: { id: session.id, className: "Reformer" },
      membership: { id: fivePlan.id },
    });
    expect(byId[offlinePaid.id]).toMatchObject({ recordType: "BOOKING_PAYMENT", amount: 8000, paymentMethod: "OFFLINE" });
    expect(byId[pendingOffline.id]).toMatchObject({ paymentStatus: "PENDING" });
    expect(body.summary).toMatchObject({ bookingPayments: 3, paidCount: 2, paidAmount: 15000 + 8000 });
  });

  it("lists newest first", async () => {
    const older = addPurchase({ createdAt: new Date(Date.now() - 60_000) });
    const newer = addBooking({ amount: 5000, memberMembershipId: null, createdAt: new Date() });
    const ids = (await payments()).data.map((item: any) => item.id);
    expect(ids.indexOf(newer.id)).toBeLessThan(ids.indexOf(older.id));
  });

  it("a failed query is a 500, never an empty list", async () => {
    addPurchase();
    const findMany = fake.prisma.membershipPurchase.findMany;
    findMany.mockImplementationOnce(async () => {
      throw new Error("connection lost");
    });
    const response = await request(app).get("/api/admin/payments").set(auth(ADMIN));
    expect(response.status).toBe(500);
    expect(response.body).toEqual({ success: false, message: "Failed to retrieve payments." });
  });
});

describe("no admin response carries a password hash", () => {
  // The in-memory fake does not apply Prisma `select` (it always returns
  // whole rows), so this checks the queries themselves: no admin read
  // asks for the whole user. Real responses are checked against
  // PostgreSQL in tests/postgres/admin-payments.pg.test.ts.
  const SAFE_USER = { select: { id: true, fullName: true, email: true, phone: true, role: true } };

  function userSpecs() {
    const specs: unknown[] = [];
    for (const table of ["booking", "membershipPurchase"] as const) {
      for (const method of ["findMany", "findUnique", "findFirst"] as const) {
        for (const [args] of (fake.prisma[table][method] as any).mock.calls) {
          for (const shape of [args?.include, args?.select]) {
            if (shape && "user" in shape) specs.push(shape.user);
          }
        }
      }
    }
    return specs;
  }

  it("payments, bookings, booking details, pending payments, payment details and purchases", async () => {
    const { booking } = kashish();
    const pendingOffline = addBooking({ userId: OTHER.id, amount: 15000, paymentStatus: "PENDING", bookingStatus: "PENDING" });
    addPurchase({ userId: OTHER.id });
    for (const table of ["booking", "membershipPurchase"] as const) {
      for (const method of ["findMany", "findUnique", "findFirst"] as const) (fake.prisma[table][method] as any).mockClear();
    }

    const paths = [
      "/api/admin/payments",
      "/api/admin/bookings",
      `/api/admin/bookings/${booking.id}`,
      "/api/admin/payments/pending",
      `/api/admin/payments/${pendingOffline.id}`,
      // (The dashboard's _count query isn't supported by the fake; it is
      // covered against PostgreSQL.)
      "/api/admin/membership-purchases",
    ];
    for (const path of paths) {
      const response = await request(app).get(path).set(auth(ADMIN));
      expect(response.status, `${path}: ${JSON.stringify(response.body).slice(0, 200)}`).toBe(200);
    }

    const specs = userSpecs();
    expect(specs.length).toBeGreaterThanOrEqual(paths.length);
    for (const spec of specs) {
      // Never the whole row (true); only explicit, password-free fields.
      expect(spec).not.toBe(true);
      expect(JSON.stringify(spec)).not.toContain("password");
    }
    // The bookings list and the Payments page use exactly the safe fields.
    expect(specs).toContainEqual(SAFE_USER);

    // The Payments response is built field by field: no user object at all.
    const text = JSON.stringify((await payments()).data);
    expect(text).not.toContain(PASSWORD_HASH);
    expect(text).not.toContain('"password"');
  });
});

describe("existing offline purchase workflows are unchanged", () => {
  async function offlinePurchase() {
    const result = await membershipService.initiateOfflineMembershipPurchase({
      membershipId: fivePlan.id,
      fullName: "Offline Customer",
      email: "offline@example.com",
      phone: "08044444444",
      userId: null,
      firstSessionId: null,
      healthDeclarationAccepted: false,
    });
    return result.purchaseId as string;
  }

  it("the pending list still shows only offline NEW purchases, and confirming moves one to PAID on the Payments list", async () => {
    addPurchase({ paymentMethod: "PAYMISH", paymentStatus: "PAID" });
    const id = await offlinePurchase();

    const listed = (await request(app).get("/api/admin/membership-purchases").set(auth(ADMIN))).body.data;
    expect(listed.map((item: any) => item.id)).toEqual([id]);

    expect((await payments()).data.find((item: any) => item.id === id)).toMatchObject({ paymentMethod: "OFFLINE", paymentStatus: "PENDING" });

    const confirmed = await request(app).post(`/api/admin/membership-purchases/${id}/confirm`).set(auth(ADMIN)).send({});
    expect(confirmed.status, JSON.stringify(confirmed.body)).toBe(200);
    expect((await payments()).data.find((item: any) => item.id === id)).toMatchObject({ paymentStatus: "PAID" });
  });

  it("rejecting moves one to FAILED with its reason", async () => {
    const id = await offlinePurchase();

    const rejected = await request(app)
      .post(`/api/admin/membership-purchases/${id}/reject`)
      .set(auth(ADMIN))
      .send({ reason: "Transfer not received." });
    expect(rejected.status, JSON.stringify(rejected.body)).toBe(200);

    expect((await payments()).data.find((item: any) => item.id === id)).toMatchObject({
      paymentStatus: "FAILED",
      paymentRejectionReason: "Transfer not received.",
    });
  });
});
