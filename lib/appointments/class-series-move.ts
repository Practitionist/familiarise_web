import { rescheduleReleasable } from "@/lib/booking/reschedule-proposals";
import type { AppointmentVM } from "./view-model";

/**
 * Whether a sold class has a session far enough ahead to move to a new weekly
 * pattern. An unsold class is planned again from Timings instead.
 */
export function classSeriesMovable(
  vm: Pick<AppointmentVM, "kind" | "bucket"> & {
    raw: Pick<AppointmentVM["raw"], "liveSeats">;
  },
  occurrences: Parameters<typeof rescheduleReleasable>[0],
  now: Date,
): boolean {
  return (
    vm.kind === "CLASS" &&
    vm.bucket !== "past" &&
    (vm.raw.liveSeats ?? 0) > 0 &&
    rescheduleReleasable(occurrences, now)
  );
}
