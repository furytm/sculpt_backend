/* eslint-disable @typescript-eslint/no-explicit-any -- services are imported dynamically after DATABASE_URL is set */
/**
 * Booking history against a REAL PostgreSQL database: the real seed
 * (renames THU-12-INTERMEDIATE, retires MON-10-INTERMEDIATE) and the
 * backfill script for bookings made before class snapshots existed.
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

vi.mock("../../src/google-calendar/google-calendar.service.js", () => ({
  googleCalendarService: { createBookingEvent: vi.fn(async () => ({ eventId: null, eventUrl: null })) },
}));

const DAY = 86_400_000;
const ROOT = path.resolve(__dirname, "../..");

describe.skipIf(!TEST_DATABASE_URL)("PostgreSQL: booking class history", () => {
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
  const tsx = (script: string, ...args: string[]) =>
    execFileSync(process.execPath, [path.join(ROOT, "node_modules/tsx/dist/cli.mjs"), script, ...args], {
      cwd: ROOT,
      env: { ...process.env, DATABASE_URL: process.env.DATABASE_URL },
      encoding: "utf8",
      stdio: "pipe",
      timeout: 120_000,
    });

  let n = 0;
  async function scheduleWithSession(code: string, className: string, tutorName: string, days = -7) {
    const schedule = await prisma.schedule.create({
      data: { code, className, tutorName, dayOfWeek: "THURSDAY", startTime: "12:00", endTime: "13:00" },
    });
    const session = await prisma.classSession.create({ data: { scheduleId: schedule.id, sessionDate: utcDay(days) } });
    return { schedule, session };
  }
  const booking = (session: any, data: any = {}) => {
    n += 1;
    return prisma.booking.create({
      data: {
        userId: member.id, sessionId: session.id, scheduleId: session.scheduleId, membershipId: plan.id,
        amount: 0, paymentReference: `SL-HIST-${n}`, paymentStatus: "PAID", paymentMethod: "OFFLINE", bookingStatus: "CONFIRMED", ...data,
      },
    });
  };
  const adminView = async (id: string) =>
    (await request(app).get("/api/admin/bookings").set(as(admin))).body.data.find((b: any) => b.id === id);
  const memberView = async (id: string) =>
    (await request(app).get("/api/bookings/my").set(as(member))).body.data.bookings.find((b: any) => b.id === id);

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
    admin = await prisma.user.create({ data: { email: "admin@example.com", role: "ADMIN", fullName: "Ada", phone: "0800", password: "x" } });
    member = await prisma.user.create({ data: { email: "mina@example.com", role: "MEMBER", fullName: "Mina", phone: "0800", password: "x" } });
    plan = await prisma.membership.create({
      data: { slug: "monthly-5", name: "5 Classes/Month", type: "GROUP", price: 90000, period: "/month", classLimit: 5, duration: "Monthly", features: [] },
    });
  });

  afterAll(async () => {
    if (prisma) {
      await activityLog.flush();
      await truncateAll();
      await prisma.$disconnect();
    }
  });

  it("the real seed's rename and replacement never change what old bookings show", async () => {
    const thu = await scheduleWithSession("THU-12-INTERMEDIATE", "Intermediate", "Betty");
    const mon = await scheduleWithSession("MON-10-INTERMEDIATE", "Intermediate", "Betty");
    const thuBooking = await booking(thu.session, { classId: "Intermediate", classNameAtBooking: "Intermediate", instructorNameAtBooking: "Betty" });
    const monBooking = await booking(mon.session, { classId: "Intermediate", classNameAtBooking: "Intermediate", instructorNameAtBooking: "Betty" });

    tsx("prisma/seed.ts");

    expect((await prisma.schedule.findUnique({ where: { code: "THU-12-INTERMEDIATE" } })).className).toBe("Pilates + Strength");
    expect((await prisma.schedule.findUnique({ where: { code: "MON-10-INTERMEDIATE" } })).isActive).toBe(false);
    for (const id of [thuBooking.id, monBooking.id]) {
      for (const view of [await adminView(id), await memberView(id)]) {
        expect(view).toMatchObject({ className: "Intermediate", instructorName: "Betty", classNameSource: "SNAPSHOT" });
      }
    }
    // The booking rows themselves are unchanged.
    expect(await prisma.booking.findUnique({ where: { id: thuBooking.id } })).toMatchObject({ sessionId: thu.session.id, classNameAtBooking: "Intermediate" });
  }, 300_000);

  it("the backfill script: dry run changes nothing; apply writes only reliable values; unverified only on request", async () => {
    const same = await scheduleWithSession("TUE-07-PILATES-STRENGTH", "Pilates + Strength", "Betty");
    const renamed = await scheduleWithSession("THU-12-INTERMEDIATE", "Pilates + Strength", "Betty"); // renamed since
    const unknown = await scheduleWithSession("SAT-09-BEGINNER", "Beginner", "Betty");
    const reliableSame = await booking(same.session, { classId: "Pilates + Strength" });
    const reliableRenamed = await booking(renamed.session, { classId: "Intermediate" });
    const unverified = await booking(unknown.session, { classId: null });
    const noClass = await prisma.booking.create({
      data: { membershipId: plan.id, amount: 90000, paymentReference: "OFFLINE-NO-CLASS", paymentStatus: "PAID", paymentMethod: "OFFLINE", bookingStatus: "CONFIRMED" },
    });
    const already = await booking(same.session, { classId: "Pilates + Strength", classNameAtBooking: "Original", instructorNameAtBooking: "Someone" });

    const dry = tsx("scripts/backfill-booking-class-snapshots.ts");
    expect(dry).toContain("RELIABLE   (from the class recorded on the booking): 2");
    expect(dry).toContain("UNVERIFIED (only the schedule's current class):       1");
    expect(dry).toContain("NO_CLASS   (no class to record):                      1");
    expect(dry).toContain(`${reliableRenamed.paymentReference}  recorded "Intermediate"  schedule THU-12-INTERMEDIATE now "Pilates + Strength"`);
    expect(dry).toContain("Dry run: nothing was changed.");
    expect(await prisma.booking.count({ where: { classNameAtBooking: { not: null } } })).toBe(1);

    const applied = tsx("scripts/backfill-booking-class-snapshots.ts", "--apply");
    expect(applied).toContain("Applied: 2 booking(s) updated (RELIABLE only).");
    const get = (b: any) => prisma.booking.findUnique({ where: { id: b.id } });
    expect(await get(reliableSame)).toMatchObject({ classNameAtBooking: "Pilates + Strength", instructorNameAtBooking: "Betty" });
    // Renamed since: the recorded class is kept and the instructor left empty.
    expect(await get(reliableRenamed)).toMatchObject({ classNameAtBooking: "Intermediate", instructorNameAtBooking: null });
    expect(await get(unverified)).toMatchObject({ classNameAtBooking: null });
    expect(await get(noClass)).toMatchObject({ classNameAtBooking: null });
    expect(await get(already)).toMatchObject({ classNameAtBooking: "Original", instructorNameAtBooking: "Someone" });
    expect(await adminView(reliableRenamed.id)).toMatchObject({ className: "Intermediate", classNameSource: "SNAPSHOT" });

    const withUnverified = tsx("scripts/backfill-booking-class-snapshots.ts", "--apply", "--include-unverified");
    expect(withUnverified).toContain("Applied: 1 booking(s) updated (RELIABLE + UNVERIFIED).");
    expect(await get(unverified)).toMatchObject({ classNameAtBooking: "Beginner", instructorNameAtBooking: "Betty" });

    // Idempotent.
    expect(tsx("scripts/backfill-booking-class-snapshots.ts", "--apply", "--include-unverified")).toContain("Applied: 0 booking(s) updated");
    expect(await get(already)).toMatchObject({ classNameAtBooking: "Original" });
  }, 300_000);
});
