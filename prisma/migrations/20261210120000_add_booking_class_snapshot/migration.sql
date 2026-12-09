-- Booking history: the class and instructor as they were when each
-- booking was confirmed. Columns only; existing bookings are NOT changed
-- here. Backfilling them is a separate, reviewed step
-- (scripts/backfill-booking-class-snapshots.ts, dry run by default).

-- AlterTable
ALTER TABLE "Booking" ADD COLUMN     "classNameAtBooking" TEXT,
ADD COLUMN     "instructorNameAtBooking" TEXT;
