/* eslint-disable @typescript-eslint/no-explicit-any -- services are imported dynamically after DATABASE_URL is set */
/**
 * GET /api/admin/payments and admin responses against a REAL PostgreSQL
 * database: real Prisma `select` (no password hash in any admin
 * response) and the real SQL of the membership-credit exclusion.
 *
 * Skipped unless TEST_DATABASE_URL is set; see
 * tests/postgres/membership-concurrency.pg.test.ts for setup. Run the
 * postgres files with --no-file-parallelism.
 */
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

vi.mock("../../src/google-calendar/google-calendar.service.js", () => ({
  googleCalendarService: { createBookingEvent: vi.fn(async () => ({ eventId: null, eventUrl: null })) },
}));
vi.mock("../../src/utils/mailer.js", () => ({
  sendPasswordResetEmail: vi.fn(async () => undefined),
  sendVerificationEmail: vi.fn(async () => undefined),
  sendPaymentConfirmationEmail: vi.fn(async () => undefined),
  sendAdminPaymentNotificationEmail: vi.fn(async () => undefined),
  sendEmailChangeCodeEmail: vi.fn(async () => undefined),
  sendEmailChangedNoticeEmail: vi.fn(async () => undefined),
}));

const DAY = 86_400_000;
const PASSWORD_HASH = "$2a$10$PG-SECRET-HASH-must-never-leave-the-server";

describe.skipIf(!TEST_DATABASE_URL)("PostgreSQL: admin payments", () => {
  let prisma: any;
  let app: any;
  let activityLog: any;
  let token: (user: any) => string;
  let admin: any;
  let member: any;
  let plan: any;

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

  beforeAll(async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    prisma = (await import("../../src/config/prisma.js")).default;
    app = (await import("../../src/app.js")).default;
    activityLog = (await import("../../src/activity-log/activity-log.service.js")).activityLog;
    const { generateAccessToken } = await import("../../src/utils/jwt.js");
    token = (user) => generateAccessToken({ userId: user.id, email: user.email, role: user.role });
  }, 60_000);

  beforeEach(async () => {
    await activityLog.flush();
    await truncateAll();
    const user = (email: string, role: string, fullName: string) =>
      prisma.user.create({ data: { email, role, fullName, phone: "0800", password: PASSWORD_HASH } });
    admin = await user("admin@example.com", "ADMIN", "Ada Admin");
    member = await user("kashishkhurana01@gmail.com", "MEMBER", "Kashish Khurana");
    plan = await prisma.membership.create({
      data: { name: "5 Classes/Month", slug: "five", type: "GROUP", price: 90000, period: "/month", classLimit: 5, duration: "Monthly", features: [] },
    });
  });

  afterAll(async () => {
    if (prisma) {
      await activityLog.flush();
      await truncateAll();
      await prisma.$disconnect();
    }
  });

  async function scenario() {
    const schedule = await prisma.schedule.create({
      data: { code: "P1", className: "Reformer", tutorName: "Tess", dayOfWeek: "MONDAY", startTime: "10:00", endTime: "11:00", capacity: 5 },
    });
    const session = await prisma.classSession.create({ data: { scheduleId: schedule.id, sessionDate: utcDay(3) } });
    const purchase = await prisma.membershipPurchase.create({
      data: {
        userId: member.id, fullName: "Kashish Khurana", email: member.email, phone: "0800",
        membershipId: plan.id, type: "NEW", amount: 90000, paymentMethod: "PAYMISH", paymentStatus: "PAID",
        paymentReference: "SL-1796146264851-2591d352",
      },
    });
    const membership = await prisma.memberMembership.create({
      data: { userId: member.id, membershipPurchaseId: purchase.id, membershipId: plan.id, status: "ACTIVE", startDate: utcDay(-1), expiryDate: utcDay(29), creditsTotal: 5, creditsUsed: 1 },
    });
    const booking = (data: any) =>
      prisma.booking.create({
        data: { fullName: "Kashish Khurana", email: member.email, phone: "0800", sessionId: session.id, scheduleId: schedule.id, membershipId: plan.id, paymentStatus: "PAID", bookingStatus: "CONFIRMED", ...data },
      });
    const credit = await booking({ userId: member.id, amount: 0, paymentMethod: "OFFLINE", memberMembershipId: membership.id, paymentReference: "SL-1796146799502-30ace7ec" });
    const firstClass = await booking({ userId: member.id, amount: 0, paymentMethod: "OFFLINE", memberMembershipId: membership.id, paymentReference: "SL-1796146264851-2591d352-FIRST-BOOKING" });
    const paidClass = await booking({ userId: member.id, amount: 15000, paymentMethod: "PAYMISH", memberMembershipId: membership.id, paymentReference: "SL-CLASS-1" });
    const offline = await booking({ amount: 8000, paymentMethod: "OFFLINE", memberMembershipId: null, paymentReference: "ADMIN-1" });
    return { purchase, credit, firstClass, paidClass, offline };
  }

  it("lists the Paymish purchase and genuine booking payments, never membership-credit bookings", async () => {
    const { purchase, credit, firstClass, paidClass, offline } = await scenario();

    const response = await request(app).get("/api/admin/payments").set(as(admin));

    expect(response.status, JSON.stringify(response.body)).toBe(200);
    const ids = response.body.data.map((item: any) => item.id);
    expect(ids).toEqual(expect.arrayContaining([purchase.id, paidClass.id, offline.id]));
    expect(ids).not.toContain(credit.id);
    expect(ids).not.toContain(firstClass.id);
    expect(response.body.data.find((item: any) => item.id === purchase.id)).toMatchObject({
      recordType: "MEMBERSHIP_PURCHASE", paymentMethod: "PAYMISH", paymentStatus: "PAID", amount: 90000,
      paymentReference: "SL-1796146264851-2591d352", purchaseType: "NEW",
    });
    expect(response.body.summary).toMatchObject({ membershipPurchases: 1, bookingPayments: 2, paidAmount: 90000 + 15000 + 8000 });
  });

  it("no admin response carries a password hash (real Prisma select)", async () => {
    const { credit, offline } = await scenario();
    await prisma.booking.update({ where: { id: offline.id }, data: { userId: member.id, paymentStatus: "PENDING", bookingStatus: "PENDING" } });

    for (const path of [
      "/api/admin/payments",
      "/api/admin/bookings",
      `/api/admin/bookings/${credit.id}`,
      "/api/admin/payments/pending",
      `/api/admin/payments/${offline.id}`,
      "/api/admin/dashboard",
      "/api/admin/membership-purchases",
    ]) {
      const response = await request(app).get(path).set(as(admin));
      expect(response.status, `${path}: ${JSON.stringify(response.body).slice(0, 200)}`).toBe(200);
      const text = JSON.stringify(response.body);
      expect(text, path).not.toContain(PASSWORD_HASH);
      expect(text, path).not.toContain('"password"');
    }

    const bookings = (await request(app).get("/api/admin/bookings").set(as(admin))).body.data;
    const linked = bookings.find((item: any) => item.id === credit.id);
    expect(Object.keys(linked.user).sort()).toEqual(["email", "fullName", "id", "phone", "role"]);
  });
});
