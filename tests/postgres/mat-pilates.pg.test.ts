/* eslint-disable @typescript-eslint/no-explicit-any -- services are imported dynamically after DATABASE_URL is set */
/**
 * Mat Pilates against a REAL PostgreSQL database: the real seed (run
 * twice), real session generation, real row locks for concurrent
 * payment confirmation, and the admin payments query's real SQL.
 *
 * Skipped unless TEST_DATABASE_URL is set; see
 * tests/postgres/membership-concurrency.pg.test.ts for setup. Run the
 * postgres files with --no-file-parallelism.
 */
import { execFileSync } from "node:child_process";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;

if (TEST_DATABASE_URL) {
  const parsed = new URL(TEST_DATABASE_URL);
  const local = ["127.0.0.1", "localhost", "::1"].includes(parsed.hostname);
  if (!local || !parsed.pathname.includes("test")) {
    throw new Error(
      "Refusing to run: TEST_DATABASE_URL must be a local database whose name contains \"test\"."
    );
  }
  parsed.searchParams.set("connection_limit", "10");
  process.env.DATABASE_URL = parsed.toString();
  process.env.JWT_ACCESS_SECRET = "test-access-secret";
  process.env.JWT_REFRESH_SECRET = "test-refresh-secret";
  process.env.RESEND_API_KEY = "re_test_dummy";
  process.env.FRONTEND_URL = "http://localhost:3000";
}

const paymish = vi.hoisted(() => ({
  initializeTransaction: vi.fn(async ({ reference }: { reference: string }) => ({
    status: true,
    data: { authorization_url: `https://pay.test/${reference}`, reference },
  })),
  verifyTransaction: vi.fn(async (reference: string) => ({ status: "success", data: { status: "COMPLETED", reference } })),
  handleWebhook: vi.fn(),
}));
vi.mock("../../src/payment/payment.service.js", () => ({ default: paymish }));
vi.mock("../../src/google-calendar/google-calendar.service.js", () => ({
  googleCalendarService: { createBookingEvent: vi.fn(async () => ({ eventId: null, eventUrl: null })) },
}));
const mailer = vi.hoisted(() => ({
  sendMembershipConfirmationEmail: vi.fn(async () => undefined),
  sendClassPurchaseConfirmationEmail: vi.fn(async () => undefined),
}));
vi.mock("../../src/utils/mailer.js", () => ({
  sendPasswordResetEmail: vi.fn(async () => undefined),
  sendVerificationEmail: vi.fn(async () => undefined),
  sendPaymentConfirmationEmail: vi.fn(async () => undefined),
  sendAdminPaymentNotificationEmail: vi.fn(async () => undefined),
  sendEmailChangeCodeEmail: vi.fn(async () => undefined),
  sendEmailChangedNoticeEmail: vi.fn(async () => undefined),
  sendMembershipConfirmationEmail: mailer.sendMembershipConfirmationEmail,
  sendClassPurchaseConfirmationEmail: mailer.sendClassPurchaseConfirmationEmail,
}));

const DAY = 86_400_000;
const ROOT = path.resolve(__dirname, "../..");

const MAT = [
  ["MON-10-MAT-PILATES", "MONDAY", "10:00", "11:00", "Betty"],
  ["TUE-10-MAT-PILATES", "TUESDAY", "10:00", "11:00", "Betty"],
  ["WED-16-MAT-PILATES", "WEDNESDAY", "16:00", "17:00", "Hope"],
  ["THU-17-MAT-PILATES", "THURSDAY", "17:00", "18:00", "Hope"],
  ["FRI-12-MAT-PILATES", "FRIDAY", "12:00", "13:00", "Hope"],
  ["SAT-12-MAT-PILATES", "SATURDAY", "12:00", "13:00", "Betty"],
] as const;
const RETIRED = ["MON-10-INTERMEDIATE", "WED-16-BEGINNER", "THU-17-PILATES-STRENGTH", "FRI-12-PILATES-STRENGTH", "SAT-12-BEGINNER"];

describe.skipIf(!TEST_DATABASE_URL)("PostgreSQL: Mat Pilates", () => {
  let prisma: any;
  let app: any;
  let activityLog: any;
  let classSessions: any;
  let token: (user: any) => string;
  let admin: any;

  const truncateAll = async () => {
    const tables: { tablename: string }[] = await prisma.$queryRaw`
      SELECT tablename FROM pg_tables
      WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'
    `;
    await prisma.$executeRawUnsafe(`TRUNCATE ${tables.map((t) => `"${t.tablename}"`).join(", ")} CASCADE`);
  };
  const as = (user: any) => ({ Authorization: `Bearer ${token(user)}` });
  const utcDay = (offset: number) => {
    const now = new Date();
    return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) + offset * DAY);
  };
  const runSeed = () =>
    execFileSync(process.execPath, [path.join(ROOT, "node_modules/tsx/dist/cli.mjs"), "prisma/seed.ts"], {
      cwd: ROOT,
      env: { ...process.env, DATABASE_URL: process.env.DATABASE_URL },
      encoding: "utf8",
      stdio: "pipe",
      timeout: 120_000,
    });

  beforeAll(async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    prisma = (await import("../../src/config/prisma.js")).default;
    app = (await import("../../src/app.js")).default;
    activityLog = (await import("../../src/activity-log/activity-log.service.js")).activityLog;
    classSessions = (await import("../../src/booking/class-session.service.js")).default;
    const { generateAccessToken } = await import("../../src/utils/jwt.js");
    token = (user) => generateAccessToken({ userId: user.id, email: user.email, role: user.role });
  }, 60_000);

  beforeEach(async () => {
    await activityLog.flush();
    await truncateAll();
    admin = await prisma.user.create({ data: { email: "admin@example.com", role: "ADMIN", fullName: "Ada Admin", phone: "0800", password: "x" } });
  });

  afterAll(async () => {
    if (prisma) {
      await activityLog.flush();
      await truncateAll();
      await prisma.$disconnect();
    }
  });

  describe("seed", () => {
    it("adds the six Mat Pilates classes, retires the five replaced ones without touching their bookings, and is idempotent", async () => {
      // Production-like starting point: the previous seed's schedules,
      // plans and a member already booked on a replaced class.
      const tutor = await prisma.tutor.create({ data: { name: "Betty" } });
      const old = async (code: string, dayOfWeek: string, startTime: string, endTime: string, tutorName: string, className: string, extra: any = {}) =>
        prisma.schedule.create({ data: { code, dayOfWeek, startTime, endTime, tutorName, className, ...extra } });
      await old("MON-09-BEGINNER", "MONDAY", "09:00", "10:00", "Betty", "Beginner", { tutorId: tutor.id });
      const monIntermediate = await old("MON-10-INTERMEDIATE", "MONDAY", "10:00", "11:00", "Betty", "Intermediate");
      await old("WED-16-BEGINNER", "WEDNESDAY", "16:00", "17:00", "Hope", "Beginner");
      await old("THU-12-INTERMEDIATE", "THURSDAY", "12:00", "13:00", "Betty", "Intermediate");
      await old("THU-17-PILATES-STRENGTH", "THURSDAY", "17:00", "18:00", "Hope", "Pilates + Strength");
      await old("FRI-12-PILATES-STRENGTH", "FRIDAY", "12:00", "13:00", "Hope", "Pilates + Strength");
      await old("SAT-12-BEGINNER", "SATURDAY", "12:00", "13:00", "Betty", "Beginner");
      const tenPlan = await prisma.membership.create({
        data: { slug: "monthly-10", name: "10 Classes/Month", type: "GROUP", price: 150000, period: "/month", classLimit: 10, duration: "Monthly", features: [] },
      });
      const member = await prisma.user.create({ data: { email: "mina@example.com", role: "MEMBER", fullName: "Mina", phone: "0800", password: "x" } });
      const held = await prisma.memberMembership.create({
        data: { userId: member.id, membershipId: tenPlan.id, status: "ACTIVE", startDate: utcDay(-1), expiryDate: utcDay(29), creditsTotal: 10, creditsUsed: 1 },
      });
      const bookedSession = await prisma.classSession.create({ data: { scheduleId: monIntermediate.id, sessionDate: utcDay(5) } });
      const existingBooking = await prisma.booking.create({
        data: { userId: member.id, sessionId: bookedSession.id, scheduleId: monIntermediate.id, membershipId: tenPlan.id, memberMembershipId: held.id, amount: 0, paymentReference: "SL-OLD-1", paymentStatus: "PAID", paymentMethod: "OFFLINE", bookingStatus: "CONFIRMED" },
      });

      runSeed();
      const afterFirst = await prisma.schedule.findMany({ orderBy: { code: "asc" } });
      runSeed();
      const afterSecond = await prisma.schedule.findMany({ orderBy: { code: "asc" } });

      // Idempotent: same schedules, same state.
      expect(afterSecond.map((s: any) => [s.id, s.code, s.className, s.isActive])).toEqual(afterFirst.map((s: any) => [s.id, s.code, s.className, s.isActive]));

      const byCode = Object.fromEntries(afterSecond.map((s: any) => [s.code, s]));
      for (const [code, day, start, end, tutorName] of MAT) {
        expect(byCode[code], code).toMatchObject({ className: "Mat Pilates", dayOfWeek: day, startTime: start, endTime: end, tutorName, isActive: true });
      }
      // Betty's existing tutor link is copied to her new classes; Hope has none to copy.
      for (const code of ["MON-10-MAT-PILATES", "TUE-10-MAT-PILATES", "SAT-12-MAT-PILATES"]) expect(byCode[code].tutorId, code).toBe(tutor.id);
      for (const code of ["WED-16-MAT-PILATES", "THU-17-MAT-PILATES", "FRI-12-MAT-PILATES"]) expect(byCode[code].tutorId, code).toBeNull();
      for (const code of RETIRED) {
        expect(byCode[code].isActive, code).toBe(false);
      }
      // Replaced classes keep their identity and name; their booking is untouched.
      expect(byCode["MON-10-INTERMEDIATE"]).toMatchObject({ id: monIntermediate.id, className: "Intermediate" });
      expect(await prisma.booking.findUnique({ where: { id: existingBooking.id } })).toMatchObject({ bookingStatus: "CONFIRMED", sessionId: bookedSession.id });
      expect(await prisma.classSession.findUnique({ where: { id: bookedSession.id } })).toMatchObject({ status: "OPEN" });

      // Thursday noon: same schedule, now Pilates + Strength.
      expect(byCode["THU-12-INTERMEDIATE"]).toMatchObject({ className: "Pilates + Strength", startTime: "12:00", endTime: "13:00", tutorName: "Betty", isActive: true });
      // Unrelated schedules stay active.
      for (const code of ["MON-09-BEGINNER", "TUE-07-PILATES-STRENGTH", "SAT-07-REFORMER-STRETCH"]) expect(byCode[code].isActive, code).toBe(true);
      // Exactly one active class at each Mat Pilates time.
      for (const [, day, start] of MAT) {
        expect(afterSecond.filter((s: any) => s.isActive && s.dayOfWeek === day && s.startTime === start), `${day} ${start}`).toHaveLength(1);
      }

      // Prices: 10 Classes/Month is ₦177,000; Mat Pilates is a ₦15,000 class pass.
      expect(await prisma.membership.findUnique({ where: { slug: "monthly-10" } })).toMatchObject({ price: 177000, kind: "MEMBERSHIP", classLimit: 10 });
      expect(await prisma.membership.findUnique({ where: { slug: "mat-pilates-class" } })).toMatchObject({ price: 15000, kind: "CLASS_PASS", type: "GROUP" });
      expect(await prisma.membership.count({ where: { kind: "CLASS_PASS" } })).toBe(1);
      // The member's existing membership is unchanged.
      expect(await prisma.memberMembership.findUnique({ where: { id: held.id } })).toMatchObject({ creditsTotal: 10, creditsUsed: 1, status: "ACTIVE" });

      // Session generation: Mat Pilates sessions on the right days, never twice; none for retired classes.
      const first = await classSessions.generateFutureSessions(14);
      const second = await classSessions.generateFutureSessions(14);
      expect(first.sessionsCreated).toBeGreaterThan(0);
      expect(second.sessionsCreated).toBe(0);
      const sessions = await prisma.classSession.findMany({ include: { schedule: true } });
      const dayIndex: Record<string, number> = { SUNDAY: 0, MONDAY: 1, TUESDAY: 2, WEDNESDAY: 3, THURSDAY: 4, FRIDAY: 5, SATURDAY: 6 };
      for (const [code, day] of MAT) {
        const mine = sessions.filter((s: any) => s.schedule.code === code);
        expect(mine.length, code).toBe(2);
        for (const s of mine) expect(new Date(s.sessionDate).getUTCDay(), code).toBe(dayIndex[day]);
      }
      expect(sessions.filter((s: any) => RETIRED.includes(s.schedule.code))).toHaveLength(1); // only the pre-existing booked one
    }, 300_000);
  });

  describe("purchases", () => {
    let groupPlan: any;
    let session: any;

    beforeEach(async () => {
      await prisma.membership.create({
        data: { slug: "mat-pilates-class", kind: "CLASS_PASS", name: "Mat Pilates Class", type: "GROUP", price: 15000, period: "per class", classLimit: 1, duration: "Single", features: [] },
      });
      groupPlan = await prisma.membership.create({
        data: { slug: "group-8", name: "Group 8", type: "GROUP", price: 90000, period: "/month", classLimit: 8, duration: "Monthly", features: [] },
      });
      const schedule = await prisma.schedule.create({
        data: { code: "MON-10-MAT-PILATES", className: "Mat Pilates", tutorName: "Betty", dayOfWeek: "MONDAY", startTime: "10:00", endTime: "11:00", capacity: 5 },
      });
      session = await prisma.classSession.create({ data: { scheduleId: schedule.id, sessionDate: utcDay(3) } });
    });

    const initiate = (email: string) =>
      request(app).post("/api/class-purchases/mat-pilates").send({
        sessionId: session.id, fullName: "Guest", email, phone: "0801", healthDeclaration: { accepted: true },
      });
    const callback = (reference: string) => request(app).get(`/api/payments/callback?reference=${encodeURIComponent(reference)}`);

    it("concurrent callbacks for one membership payment send exactly one customer email", async () => {
      const membershipService = (await import("../../src/membership/membership.service.js")).default;
      const { reference } = await membershipService.initiateNewMembershipPurchase({
        membershipId: groupPlan.id, fullName: "Gina Guest", email: "gina@example.com", phone: "0801", userId: null,
      });
      mailer.sendMembershipConfirmationEmail.mockClear();

      await Promise.all([1, 2, 3, 4].map(() => callback(reference)));
      await membershipService.completeMembershipPurchase(reference); // the webhook's call

      expect(mailer.sendMembershipConfirmationEmail).toHaveBeenCalledTimes(1);
      const purchase = await prisma.membershipPurchase.findUnique({ where: { paymentReference: reference } });
      expect(purchase).toMatchObject({ paymentStatus: "PAID" });
      expect(purchase.customerEmailSentAt).toBeInstanceOf(Date);
      expect(await prisma.memberMembership.count({ where: { membershipPurchaseId: purchase.id } })).toBe(1);
    });

    it("concurrent callbacks for one payment confirm exactly one booking", async () => {
      const { reference } = (await initiate("ama@example.com")).body.data;
      mailer.sendClassPurchaseConfirmationEmail.mockClear();

      await Promise.all([1, 2, 3, 4].map(() => callback(reference)));
      expect(mailer.sendClassPurchaseConfirmationEmail).toHaveBeenCalledTimes(1);

      const purchase = await prisma.classPurchase.findUnique({ where: { paymentReference: reference } });
      expect(purchase).toMatchObject({ paymentStatus: "PAID" });
      expect(purchase.bookingId).toBeTruthy();
      expect(await prisma.booking.count({ where: { sessionId: session.id, bookingStatus: "CONFIRMED" } })).toBe(1);
      expect(await prisma.healthSafetyForm.count({ where: { bookingId: purchase.bookingId } })).toBe(1);
      expect(await prisma.memberMembership.count()).toBe(0);
    });

    it("two customers paying for the last seat at once: one booked, the other recorded for an admin", async () => {
      const filler = await prisma.schedule.findFirst();
      for (let i = 0; i < 4; i += 1) {
        await prisma.booking.create({
          data: { sessionId: session.id, scheduleId: filler.id, membershipId: groupPlan.id, amount: 0, paymentReference: `FILL-${i}`, paymentStatus: "PAID", paymentMethod: "OFFLINE", bookingStatus: "CONFIRMED" },
        });
      }
      const a = (await initiate("a@example.com")).body.data.reference;
      const b = (await initiate("b@example.com")).body.data.reference;
      mailer.sendClassPurchaseConfirmationEmail.mockClear();

      await Promise.all([callback(a), callback(b)]);
      // Only the customer who got the seat is told it is booked.
      expect(mailer.sendClassPurchaseConfirmationEmail).toHaveBeenCalledTimes(1);

      expect(await prisma.booking.count({ where: { sessionId: session.id, bookingStatus: "CONFIRMED" } })).toBe(5);
      const purchases = await prisma.classPurchase.findMany();
      expect(purchases.every((p: any) => p.paymentStatus === "PAID")).toBe(true);
      expect(purchases.filter((p: any) => p.bookingId)).toHaveLength(1);
      expect(purchases.filter((p: any) => p.bookingFailureReason === "This group session is full.")).toHaveLength(1);
    });

    it("a guest registers with the Mat Pilates reference and logs in (concurrently): linked once, nothing duplicated", async () => {
      const { reference } = (await initiate("Gina@Example.com")).body.data;
      await callback(reference);
      const paid = await prisma.classPurchase.findUnique({ where: { paymentReference: reference } });
      expect(paid.bookingId).toBeTruthy();

      const registered = await request(app).post("/api/auth/register").send({
        fullName: "Gina Guest", email: "gina@example.com", phone: "0801",
        password: "CorrectHorse1!", confirmPassword: "CorrectHorse1!", bookingReference: reference,
      });
      expect(registered.status, JSON.stringify(registered.body)).toBe(201);
      const userId = registered.body.data.user.id;

      // Several logins at once: the purchase is linked exactly once.
      const logins = await Promise.all([1, 2, 3, 4].map(() =>
        request(app).post("/api/auth/login").send({ email: "gina@example.com", password: "CorrectHorse1!" })));
      expect(logins.every((r) => r.status === 200)).toBe(true);

      const linked = await prisma.classPurchase.findUnique({ where: { id: paid.id } });
      expect(linked).toMatchObject({ userId, paymentStatus: "PAID", amount: 15000, paymentReference: reference, bookingId: paid.bookingId });
      expect(await prisma.booking.findUnique({ where: { id: paid.bookingId } })).toMatchObject({ userId, bookingStatus: "CONFIRMED" });
      expect(await prisma.booking.count({ where: { sessionId: session.id } })).toBe(1);
      expect(await prisma.healthSafetyForm.count({ where: { bookingId: paid.bookingId } })).toBe(1);
      expect(await prisma.classPurchase.count()).toBe(1);
      const mine = (await request(app).get("/api/bookings/my").set("Cookie", logins[0].headers["set-cookie"])).body.data.bookings;
      expect(mine.map((b: any) => b.id)).toEqual([paid.bookingId]);
    });

    it("admin payments: the purchase once (₦15,000 PAYMISH), its booking not counted again", async () => {
      const { reference } = (await initiate("ama@example.com")).body.data;
      await callback(reference);

      const response = await request(app).get("/api/admin/payments").set(as(admin));

      expect(response.status, JSON.stringify(response.body)).toBe(200);
      expect(response.body.data).toHaveLength(1);
      expect(response.body.data[0]).toMatchObject({ recordType: "CLASS_PURCHASE", amount: 15000, paymentMethod: "PAYMISH", paymentStatus: "PAID", paymentReference: reference });
      expect(response.body.summary).toMatchObject({ classPurchases: 1, bookingPayments: 0, paidAmount: 15000 });
    });
  });
});
