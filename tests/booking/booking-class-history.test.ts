/* eslint-disable @typescript-eslint/no-explicit-any -- loosely typed fake rows and HTTP bodies */
/**
 * Booking history keeps the class and instructor a booking was made for,
 * even after its schedule is renamed or replaced (e.g. Monday 10:00
 * Intermediate -> Mat Pilates).
 *
 * Bookings are created through the real paths (member credit booking,
 * admin walk-in, admin offline-paid booking, a membership's first class,
 * a Mat Pilates purchase); the schedule is then renamed IN PLACE (the
 * worst case; the seed itself retires and replaces), and the member and
 * admin booking history are read back.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { createFakePrisma } from "../helpers/fake-prisma";
import { resolveBookingClass } from "../../src/booking/booking-class-history";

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
vi.mock("../../src/utils/mailer.js", () => ({
  sendPasswordResetEmail: vi.fn(async () => undefined),
  sendVerificationEmail: vi.fn(async () => undefined),
  sendPaymentConfirmationEmail: vi.fn(async () => undefined),
  sendAdminPaymentNotificationEmail: vi.fn(async () => undefined),
  sendMembershipConfirmationEmail: vi.fn(async () => undefined),
  sendClassPurchaseConfirmationEmail: vi.fn(async () => undefined),
}));
vi.mock("../../src/admin/admin-notification.service.js", () => ({
  adminNotificationService: { createForAllAdmins: vi.fn(async () => ({ created: 0, pushSent: 0 })) },
}));

let app: any;
let tokenFor: (user: any) => string;
let membershipService: any;
let authService: any;

const DAY = 86_400_000;
const ADMIN = { id: "admin_1", email: "admin@example.com", role: "ADMIN" };
const MEMBER = { id: "member_1", email: "mina@example.com", role: "MEMBER" };
const auth = (user: any) => ({ Authorization: `Bearer ${tokenFor(user)}` });
const utcDay = (offset: number) => {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) + offset * DAY);
};

let groupPlan: any;

function addSession(className: string, tutorName: string, days = 3) {
  const schedule = fake.insert("schedule", {
    className, tutorName, code: `S${fake.tables.schedule.length + 1}`, dayOfWeek: "MONDAY",
    startTime: "10:00", endTime: "11:00", capacity: 5, isActive: true,
  });
  return fake.insert("classSession", { scheduleId: schedule.id, sessionDate: utcDay(days), status: "OPEN" });
}

/** The studio replaces the class at this time: renamed in place (worst case). */
function renameSchedule(session: any, className: string, tutorName: string) {
  const schedule = fake.get("schedule", session.scheduleId);
  schedule.className = className;
  schedule.tutorName = tutorName;
}

async function history(bookingId: string, userId = MEMBER.id) {
  const mine = userId
    ? (await request(app).get("/api/bookings/my").set(auth({ ...MEMBER, id: userId }))).body
    : null;
  const all = (await request(app).get("/api/admin/bookings").set(auth(ADMIN))).body.data;
  const one = (await request(app).get(`/api/admin/bookings/${bookingId}`).set(auth(ADMIN))).body.data;
  const myRows = mine?.data?.bookings ?? [];
  return {
    member: Array.isArray(myRows) ? myRows.find((b: any) => b.id === bookingId) : undefined,
    adminList: all.find((b: any) => b.id === bookingId),
    adminOne: one,
  };
}

const pick = (row: any) => row && { className: row.className, instructorName: row.instructorName, classNameSource: row.classNameSource };

beforeAll(async () => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  app = (await import("../../src/app.js")).default;
  membershipService = (await import("../../src/membership/membership.service.js")).default;
  authService = (await import("../../src/auth/auth.service.js")).default;
  const { generateAccessToken } = await import("../../src/utils/jwt.js");
  tokenFor = (user) => generateAccessToken({ userId: user.id, email: user.email, role: user.role } as any);
}, 60_000);

beforeEach(() => {
  fake.reset();
  paymish.verifyTransaction.mockReset();
  for (const user of [ADMIN, MEMBER]) fake.insert("user", { ...user, fullName: user.id, phone: "08000000000", password: "x" });
  groupPlan = fake.insert("membership", { name: "Group 8", slug: "group-8", type: "GROUP", price: 90000, period: "/month", classLimit: 8, duration: "Monthly", isActive: true, features: [] });
  fake.insert("membership", { name: "Mat Pilates Class", slug: "mat-pilates-class", kind: "CLASS_PASS", type: "GROUP", price: 15000, period: "per class", classLimit: 1, duration: "Single", isActive: true, features: [] });
  fake.insert("memberMembership", { userId: MEMBER.id, membershipId: groupPlan.id, status: "ACTIVE", startDate: utcDay(-1), expiryDate: utcDay(29), creditsTotal: 8, creditsUsed: 0 });
});

describe("old bookings keep their original class after the schedule is replaced", () => {
  it("Intermediate (member credit booking) stays Intermediate, with Betty, in member and admin history", async () => {
    const session = addSession("Intermediate", "Betty");
    const booked = await request(app).post("/api/bookings/member-session").set(auth(MEMBER))
      .send({ classSessionId: session.id, bookingType: "GROUP", healthDeclaration: { accepted: true } });
    expect(booked.status).toBe(201);
    const bookingId = booked.body.data?.id ?? booked.body.booking?.id ?? fake.tables.booking[0].id;
    expect(fake.get("booking", bookingId)).toMatchObject({ classNameAtBooking: "Intermediate", instructorNameAtBooking: "Betty" });

    renameSchedule(session, "Mat Pilates", "Hope");

    const { member, adminList, adminOne } = await history(bookingId);
    const expected = { className: "Intermediate", instructorName: "Betty", classNameSource: "SNAPSHOT" };
    expect(pick(member)).toEqual(expected);
    expect(pick(adminList)).toEqual(expected);
    expect(pick(adminOne)).toEqual(expected);
    // The session relationship is untouched (the schedule now says Mat Pilates).
    expect(member.session.id).toBe(session.id);
    expect(member.session.schedule.className).toBe("Mat Pilates");
  });

  it("Beginner (admin walk-in) stays Beginner", async () => {
    const session = addSession("Beginner", "Hope");
    const added = await request(app).post(`/api/admin/sessions/${session.id}/offline-attendees`).set(auth(ADMIN))
      .send({ fullName: "Walk In", email: "walk@example.com", phone: "08030000001", ratePlanId: groupPlan.id });
    expect(added.status, JSON.stringify(added.body)).toBe(201);
    const bookingId = added.body.data.id;

    renameSchedule(session, "Mat Pilates", "Hope");

    const { adminList, adminOne } = await history(bookingId, "");
    expect(pick(adminList)).toEqual({ className: "Beginner", instructorName: "Hope", classNameSource: "SNAPSHOT" });
    expect(pick(adminOne)).toMatchObject({ className: "Beginner" });
  });

  it("Pilates + Strength (admin offline-paid member booking) keeps its name", async () => {
    const session = addSession("Pilates + Strength", "Hope");
    const added = await request(app).post(`/api/admin/sessions/${session.id}/members`).set(auth(ADMIN))
      .send({ userId: MEMBER.id, mode: "PAID_OFFLINE", ratePlanId: groupPlan.id });
    expect(added.status, JSON.stringify(added.body)).toBe(201);
    const bookingId = added.body.data.booking.id;

    renameSchedule(session, "Mat Pilates", "Hope");

    const { member, adminList } = await history(bookingId);
    expect(pick(member)).toMatchObject({ className: "Pilates + Strength", classNameSource: "SNAPSHOT" });
    expect(pick(adminList)).toMatchObject({ className: "Pilates + Strength", classNameSource: "SNAPSHOT" });
  });

  it("a membership's first class (booked on registration) keeps its name", async () => {
    const session = addSession("Intermediate", "Betty");
    const { reference } = await membershipService.initiateNewMembershipPurchase({
      membershipId: groupPlan.id, fullName: "Gina Guest", email: "gina@example.com", phone: "0801", userId: null,
      firstSessionId: session.id, firstClassId: "Intermediate", healthDeclarationAccepted: true,
    });
    await membershipService.completeMembershipPurchase(reference);
    const { user } = await authService.register({ fullName: "Gina Guest", email: "gina@example.com", password: "CorrectHorse1!", phone: "0801", bookingReference: reference });
    const first = fake.tables.booking.find((b: any) => b.paymentReference === `${reference}-FIRST-BOOKING`);
    expect(first).toMatchObject({ bookingStatus: "CONFIRMED", classNameAtBooking: "Intermediate", instructorNameAtBooking: "Betty" });

    renameSchedule(session, "Mat Pilates", "Hope");

    const { member } = await history(first.id, user.id);
    expect(pick(member)).toEqual({ className: "Intermediate", instructorName: "Betty", classNameSource: "SNAPSHOT" });
  });

  it("a replaced (retired) schedule's booking keeps its name alongside the new class", async () => {
    const old = addSession("Intermediate", "Betty");
    const booked = await request(app).post("/api/bookings/member-session").set(auth(MEMBER))
      .send({ classSessionId: old.id, bookingType: "GROUP", healthDeclaration: { accepted: true } });
    const bookingId = fake.tables.booking.find((b: any) => b.sessionId === old.id).id;
    expect(booked.status).toBe(201);
    fake.get("schedule", old.scheduleId).isActive = false; // what the seed does
    addSession("Mat Pilates", "Betty");

    const { member } = await history(bookingId);
    expect(pick(member)).toMatchObject({ className: "Intermediate", classNameSource: "SNAPSHOT" });
  });
});

describe("new Mat Pilates bookings show Mat Pilates", () => {
  it("from a Mat Pilates purchase", async () => {
    const session = addSession("Mat Pilates", "Betty", 4);
    const started = await request(app).post("/api/class-purchases/mat-pilates").set(auth(MEMBER))
      .send({ sessionId: session.id, fullName: "Mina", email: MEMBER.email, phone: "0801", healthDeclaration: { accepted: true } });
    const reference = started.body.data.reference;
    paymish.verifyTransaction.mockResolvedValueOnce({ status: "success", data: { status: "COMPLETED", reference } });
    await request(app).get(`/api/payments/callback?reference=${reference}`);
    const bookingId = fake.tables.classPurchase[0].bookingId;

    const { member, adminList } = await history(bookingId);
    expect(pick(member)).toEqual({ className: "Mat Pilates", instructorName: "Betty", classNameSource: "SNAPSHOT" });
    expect(pick(adminList)).toEqual({ className: "Mat Pilates", instructorName: "Betty", classNameSource: "SNAPSHOT" });
  });
});

describe("bookings made before snapshots existed", () => {
  it("use the class recorded on the booking; only an unchanged schedule supplies the instructor", async () => {
    const session = addSession("Mat Pilates", "Hope"); // renamed since the booking
    const legacy = fake.insert("booking", {
      userId: MEMBER.id, sessionId: session.id, scheduleId: session.scheduleId, membershipId: groupPlan.id,
      classId: "Intermediate", amount: 0, paymentReference: "SL-LEGACY-1", paymentStatus: "PAID", paymentMethod: "OFFLINE", bookingStatus: "CONFIRMED",
    });
    const { member, adminList } = await history(legacy.id);
    expect(pick(member)).toEqual({ className: "Intermediate", instructorName: null, classNameSource: "BOOKING_RECORD" });
    expect(pick(adminList)).toEqual({ className: "Intermediate", instructorName: null, classNameSource: "BOOKING_RECORD" });
  });

  it("with nothing recorded, fall back to the current schedule, flagged as such", async () => {
    const session = addSession("Beginner", "Hope");
    const legacy = fake.insert("booking", {
      userId: MEMBER.id, sessionId: session.id, scheduleId: session.scheduleId, membershipId: groupPlan.id,
      amount: 0, paymentReference: "SL-LEGACY-2", paymentStatus: "PAID", paymentMethod: "OFFLINE", bookingStatus: "CONFIRMED",
    });
    const { member } = await history(legacy.id);
    expect(pick(member)).toEqual({ className: "Beginner", instructorName: "Hope", classNameSource: "CURRENT_SCHEDULE" });
  });

  it("resolution order: snapshot, then the booking's record, then the current schedule", () => {
    const schedule = { className: "Mat Pilates", tutorName: "Hope" };
    expect(resolveBookingClass({ classNameAtBooking: "Beginner", instructorNameAtBooking: "Betty", classId: "X", session: { schedule } }))
      .toEqual({ className: "Beginner", instructorName: "Betty", classNameSource: "SNAPSHOT" });
    expect(resolveBookingClass({ classId: "Mat Pilates", session: { schedule } }))
      .toEqual({ className: "Mat Pilates", instructorName: "Hope", classNameSource: "BOOKING_RECORD" });
    expect(resolveBookingClass({ classId: "Intermediate", schedule }))
      .toEqual({ className: "Intermediate", instructorName: null, classNameSource: "BOOKING_RECORD" });
    expect(resolveBookingClass({})).toEqual({ className: null, instructorName: null, classNameSource: "NONE" });
  });
});
