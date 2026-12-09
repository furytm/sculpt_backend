/**
 * Booking history: the class and instructor a booking was for.
 *
 * A schedule can be renamed or replaced (e.g. Monday 10:00 Intermediate ->
 * Mat Pilates), so history never reads the schedule's CURRENT name when
 * the booking recorded its own:
 *
 *   1. classNameAtBooking / instructorNameAtBooking: saved when the
 *      booking was confirmed (SNAPSHOT);
 *   2. classId: the class name stored on the booking when it was created
 *      (BOOKING_RECORD; older bookings);
 *   3. only if neither exists, the schedule's current values
 *      (CURRENT_SCHEDULE), flagged so it can be told apart.
 */

type ScheduleLike = { className: string; tutorName: string | null } | null | undefined;

/** Fields to save on a booking when it is confirmed for a session. */
export function classSnapshot(schedule: ScheduleLike) {
  if (!schedule) return {};
  return {
    classNameAtBooking: schedule.className,
    instructorNameAtBooking: schedule.tutorName ?? null,
  };
}

export type ClassNameSource = "SNAPSHOT" | "BOOKING_RECORD" | "CURRENT_SCHEDULE" | "NONE";

type BookingLike = {
  classNameAtBooking?: string | null;
  instructorNameAtBooking?: string | null;
  classId?: string | null;
  session?: { schedule?: ScheduleLike } | null;
  schedule?: ScheduleLike;
};

/** The class and instructor to show for this booking, and where they came from. */
export function resolveBookingClass(booking: BookingLike): {
  className: string | null;
  instructorName: string | null;
  classNameSource: ClassNameSource;
} {
  const current = booking.session?.schedule ?? booking.schedule ?? null;

  if (booking.classNameAtBooking) {
    return {
      className: booking.classNameAtBooking,
      instructorName: booking.instructorNameAtBooking ?? null,
      classNameSource: "SNAPSHOT",
    };
  }
  if (booking.classId) {
    // The instructor wasn't recorded; the current one is shown only when
    // the schedule still has the class the booking recorded.
    const sameClass = current && current.className === booking.classId;
    return {
      className: booking.classId,
      instructorName: sameClass ? current.tutorName ?? null : null,
      classNameSource: "BOOKING_RECORD",
    };
  }
  if (current) {
    return { className: current.className, instructorName: current.tutorName ?? null, classNameSource: "CURRENT_SCHEDULE" };
  }
  return { className: null, instructorName: null, classNameSource: "NONE" };
}

/** A booking with its historical class fields added (nothing removed). */
export function withClassHistory<T extends BookingLike>(booking: T) {
  return { ...booking, ...resolveBookingClass(booking) };
}
