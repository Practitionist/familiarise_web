/**
 * The new date a host may offer for a webinar they confirmedly missed: once,
 * within 3 days of the confirmation, and at most 14 days after it. It replaces
 * the missed session, so it is not a move and does not count as one. With no
 * new date, or when that is missed too, the settlement job refunds every buyer.
 */
import type { Tx } from "@/lib/prisma";
import { BookingRuleError } from "./booking-rule-error";
import { createMakeUpOccurrence } from "./class-sessions";
import {
  hadNewDate,
  makeUpStartsByDeadline,
  MAKEUP_WINDOW_DAYS,
  newDateWindow,
  OPEN_WEBINAR_ABSENCE,
  WEBINAR_NEW_DATE_DAYS,
} from "./misses";
import {
  appendCreationHistory,
  transitionOccurrenceCompletion,
} from "./transitions";

/** The history reason of the missed session and of the one that replaces it; never a move's. */
export const NEW_DATE_REASON = "New date after the host missed the webinar";

type OccurrenceReads = Pick<Tx, "appointmentOccurrence">;

/** The missed session a new date may still replace, or null when the webinar has none. */
export async function readMissedWebinar(
  db: OccurrenceReads,
  appointmentId: string,
) {
  const missed = await db.appointmentOccurrence.findFirst({
    where: { ...OPEN_WEBINAR_ABSENCE, appointmentId },
    select: {
      id: true,
      ordinal: true,
      startsAt: true,
      endsAt: true,
      expertProfileId: true,
      outcomeConfirmedAt: true,
    },
  });
  if (!missed?.outcomeConfirmedAt || (await hadNewDate(db, appointmentId))) {
    return null;
  }
  return { ...missed, ...newDateWindow(missed.outcomeConfirmedAt) };
}

export type MissedWebinar = NonNullable<
  Awaited<ReturnType<typeof readMissedWebinar>>
>;

/** Puts the new date in the missed session's place, which is CANCELLED so no reader waits for it or sells by its time. Called under the appointment lock the settlement job also takes. */
export async function placeNewDate(
  tx: Pick<Tx, "appointmentOccurrence" | "bookingStatusHistory">,
  args: {
    appointmentId: string;
    organizationId: string | null;
    missed: MissedWebinar;
    startsAt: Date;
    endsAt: Date;
    actorUserId: string;
    now: Date;
  },
): Promise<string> {
  const { appointmentId, missed, startsAt, endsAt, now } = args;
  // Read after the lock: the job may have started refunding while this waited.
  if (Date.now() >= missed.offerBy.getTime()) {
    throw new BookingRuleError(
      "RETIME_NOT_ALLOWED",
      `The ${WEBINAR_NEW_DATE_DAYS} days to offer a new date are over, and everyone who bought a seat is being refunded.`,
    );
  }
  if (!makeUpStartsByDeadline(startsAt, missed.latestStart)) {
    throw new BookingRuleError(
      "RETIME_NOT_ALLOWED",
      `Pick a time within ${MAKEUP_WINDOW_DAYS} days of the missed webinar being confirmed.`,
    );
  }
  const history = {
    actorUserId: args.actorUserId,
    organizationId: args.organizationId,
    appointmentId,
    reason: NEW_DATE_REASON,
    at: now,
  };
  const replaced = await transitionOccurrenceCompletion(tx, {
    ...history,
    where: {
      id: missed.id,
      ...OPEN_WEBINAR_ABSENCE,
      outcomeConfirmedAt: missed.outcomeConfirmedAt,
    },
    to: "CANCELLED",
    fromIn: ["VOIDED"],
    allowZero: true,
  });
  if (replaced === 0) {
    throw new BookingRuleError(
      "RETIME_NOT_ALLOWED",
      "This webinar changed while you were setting a new date. Refresh and try again.",
    );
  }
  const created = await createMakeUpOccurrence(tx, {
    appointmentId,
    ordinal: missed.ordinal,
    startsAt,
    endsAt,
    expertProfileId: missed.expertProfileId,
    movedAt: now,
  });
  await appendCreationHistory(
    tx,
    "OCCURRENCE",
    created.id,
    "SCHEDULED",
    history,
  );
  return created.id;
}
