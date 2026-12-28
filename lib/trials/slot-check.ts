/**
 * The one answer to "may a trial sit at this time": inside the expert's
 * published availability and free on both calendars, read on the caller's
 * transaction so the check and the write commit together. The buyer's pick,
 * the expert's accept and a trial reschedule all ask it.
 */
import type { Tx } from "@/lib/prisma";
import { learnerClashRefusal } from "@/lib/payments/checkout/occupancy-validate";
import {
  findUncoveredAtom,
  loadPublishedCoverage,
  windowAtoms,
} from "@/utils/scheduling-engine/availabilityCoverage";
import {
  buildExpertOccupancyWhere,
  OCCUPYING_OCCURRENCE_WHERE,
} from "@/utils/scheduling-engine/occupancyPolicy";
import { SEAT_CLASH_UNCONFIRMED_MESSAGE } from "@/lib/booking/seat-clash";
import { holdsTimeDuring } from "@/utils/scheduling-engine/extendedTime";

/** Why a trial time was refused; null means it may be written. */
export type TrialWindowRefusal =
  "OUTSIDE_AVAILABILITY" | "SLOT_TAKEN" | "SEAT_CLASH_UNCONFIRMED";

export interface TrialWindow {
  expertProfileId: string;
  expertUserId: string;
  learnerUserId: string;
  startsAt: Date;
  endsAt: Date;
  /** Appointments whose own rows must not count as a conflict (the trial being moved). */
  selfHoldAppointmentIds: string[];
  /** A new trial only: whether the learner confirmed booking over a seat they hold. A move refuses. */
  seatClash?: { accepted: boolean };
}

/**
 * Why either participant is not free for the window, under checkout's own
 * predicates: every occupying row the host hosts, attends or co-hosts, and the
 * learner's calendar including dual-role and lapsed seats.
 */
export async function validateSlotAvailability(
  db: Tx,
  seller: { expertProfileId: string; userId: string },
  learnerUserId: string,
  startTime: Date,
  endTime: Date,
  selfHoldAppointmentIds: string[],
  seatClash?: TrialWindow["seatClash"],
): Promise<TrialWindowRefusal | null> {
  const overlapping = await db.appointmentOccurrence.findFirst({
    where: {
      ...OCCUPYING_OCCURRENCE_WHERE,
      ...(selfHoldAppointmentIds.length > 0
        ? { appointmentId: { notIn: selfHoldAppointmentIds } }
        : {}),
      appointment: buildExpertOccupancyWhere(
        seller.expertProfileId,
        seller.userId,
        new Date(),
      ),
      ...holdsTimeDuring({ startsAt: startTime, endsAt: endTime }),
    },
    select: { id: true },
  });
  if (overlapping) return "SLOT_TAKEN";

  const refusal = await learnerClashRefusal(
    db,
    {
      userId: learnerUserId,
      windows: [{ startsAt: startTime, endsAt: endTime }],
      selfHoldAppointmentIds,
    },
    seatClash,
  );
  return refusal === "BUSY" ? "SLOT_TAKEN" : refusal;
}

/**
 * The published window first (a time never on offer is a 400, not a lost
 * race), then both calendars. Enforced whoever writes the time: a trial is a
 * booking.
 */
export async function trialWindowRefusal(
  db: Tx,
  window: TrialWindow,
): Promise<TrialWindowRefusal | null> {
  const { weeklyRows, customRows } = await loadPublishedCoverage(
    db,
    window.expertProfileId,
    window.startsAt,
    window.endsAt,
  );
  if (
    findUncoveredAtom(
      windowAtoms(window.startsAt, window.endsAt),
      weeklyRows,
      customRows,
    )
  ) {
    return "OUTSIDE_AVAILABILITY";
  }
  return validateSlotAvailability(
    db,
    {
      expertProfileId: window.expertProfileId,
      userId: window.expertUserId,
    },
    window.learnerUserId,
    window.startsAt,
    window.endsAt,
    window.selfHoldAppointmentIds,
    window.seatClash,
  );
}

/** User copy for each refusal, written for whoever picked the time. */
export const TRIAL_WINDOW_REFUSAL_COPY: Record<TrialWindowRefusal, string> = {
  OUTSIDE_AVAILABILITY:
    "That time isn't in the expert's open hours any more. Pick another time.",
  SLOT_TAKEN: "That time was just taken. Pick another time.",
  SEAT_CLASH_UNCONFIRMED: SEAT_CLASH_UNCONFIRMED_MESSAGE,
};

/** HTTP status for each refusal: never on offer is a 400, taken is a 409. */
export const TRIAL_WINDOW_REFUSAL_STATUS: Record<TrialWindowRefusal, number> = {
  OUTSIDE_AVAILABILITY: 400,
  SLOT_TAKEN: 409,
  SEAT_CLASH_UNCONFIRMED: 409,
};
