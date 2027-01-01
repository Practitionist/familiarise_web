// Checkout's occupancy checks: published coverage, and the expert's
// and the learner's calendars.

import {
  findUncoveredAtom,
  loadPublishedCoverage,
  windowAtoms,
} from "@/utils/scheduling-engine/availabilityCoverage";
import {
  liveParticipant,
  NOT_COLLABORATOR_ROW,
} from "@/lib/booking/participants";
import type { Tx } from "@/lib/prisma";
import type { CheckoutInput } from "@/schemas/checkout";
import { Prisma } from "@prisma/client";
import { validateSlotTiming } from "@/lib/payments/utils/slot-validation";
import {
  buildExpertOccupancyWhere,
  buildDeadSeatFilter,
  buildDeadHoldFilter,
  buildOccupiedAppointmentFilter,
  OCCUPYING_OCCURRENCE_WHERE,
} from "@/utils/scheduling-engine/occupancyPolicy";
import {
  EXTENSION_READ,
  heldUntil,
  holdsTimeDuring,
} from "@/utils/scheduling-engine/extendedTime";
import { checkConsent } from "@/lib/compliance/dpdp";
import { PURPOSE_CODES } from "@/lib/compliance/purpose-codes";
import { SlotTakenError } from "@/lib/booking/booking-rule-error";
import { isOwnSeat, seatClashUnconfirmedError } from "@/lib/booking/seat-clash";
import {
  buildLiveHoldPaymentFilter,
  findSelfHoldAppointmentIds,
} from "@/lib/payments/checkout/self-hold";

/**
 * Validate slot availability with protection against race conditions
 * Checks for:
 * 1. Confirmed overlapping bookings
 * 2. Duplicate tentative bookings by same user
 * 3. Excessive tentative bookings (rate limiting)
 *
 * #1463 — returns the buyer's own self-held appointment ids so the caller's
 * own conflict checks can exclude the same rows this function did; re-deriving
 * them there would be a second query answering an identical question.
 */
export async function validateSlotAvailability(
  tx: Tx,
  data: CheckoutInput,
  buyerUserId?: string,
  expertUserId?: string, // NEW: Filter by expert to prevent blocking across different experts
  /**
   * #1465-triage — the SERVER-resolved org scope for this request, which is
   * what `findReusablePendingOrderPayment` matches on. Defaults to null
   * (personal) so a caller that cannot resolve it fails closed: an org-scoped
   * hold then keeps blocking rather than being excluded from availability by a
   * request that could never resume it.
   */
  organizationId: string | null = null,
  expertProfileId?: string,
): Promise<{ selfHoldAppointmentIds: string[] }> {
  if (!data.startsAt || !data.endsAt) return { selfHoldAppointmentIds: [] };

  // LCY-2 consent cascade (#701/#1230) — an expert who withdrew
  // SESSION_BOOKING consent must not receive new bookings. Fail-closed:
  // no artifact or withdrawn artifact ⇒ block.
  if (expertUserId) {
    // #1421 — `tx`, not the global client. Every caller of this helper is
    // already inside an interactive transaction, and under PG_POOL_MAX=1 that
    // transaction holds the pool's only connection: a global-client read here
    // waits for a connection that cannot be freed until the transaction it is
    // blocking commits, so checkout died at the 3 s pg connect timeout with
    // "timeout exceeded when trying to connect". The dynamic imports this
    // block used to carry are gone too; both symbols are static imports above.
    if (
      !(await checkConsent(
        {
          userId: expertUserId,
          purposeCode: PURPOSE_CODES.SESSION_BOOKING,
        },
        tx,
      ))
    ) {
      throw Object.assign(
        new Error("This expert isn't taking bookings right now."),
        { httpStatus: 403, code: "CONSENT_WITHDRAWN" },
      );
    }
  }

  const slotStart = new Date(data.startsAt);
  const slotEnd = new Date(data.endsAt);
  const now = new Date();

  // 0. Validate slot is not in the past or too soon (minimum lead time check)
  const timingError = validateSlotTiming(slotStart);
  if (timingError) {
    throw new Error(timingError);
  }

  // 0b. Validate the whole [start, end) window against the expert's
  // PUBLISHED availability. #1320 — this used to check the window against the
  // single row the client named (`availabilityWindowWeeklyId`), so a two-hour
  // booking spanning two adjacent one-hour rows was rejected even though the
  // expert-page grid drew them as one block and the generator now merges
  // them. The rule is now interval containment against the UNION of the
  // expert's rows: every 30-minute atom of the window must fall inside
  // some published row. The named id, when present, still proves ownership
  // and catches a soft-deleted profile (B13); it is no longer the boundary.
  let resolvedProfileId = expertProfileId;
  if (data.availabilityWindowWeeklyId || data.availabilityWindowCustomId) {
    // Both row kinds are read for the same three facts, so they share one
    // include; a checkout names at most one of them.
    const namedRowInclude = {
      expertProfile: {
        select: { id: true, userId: true, deletedAt: true },
      },
    } as const;
    const named =
      (data.availabilityWindowWeeklyId
        ? await tx.availabilityWindowWeekly.findUnique({
            where: { id: data.availabilityWindowWeeklyId },
            include: namedRowInclude,
          })
        : null) ??
      (data.availabilityWindowCustomId
        ? await tx.availabilityWindowCustom.findUnique({
            where: { id: data.availabilityWindowCustomId },
            include: namedRowInclude,
          })
        : null);
    // A named row can legitimately vanish mid-checkout: a save on the
    // expert's side coalesces adjacent rows into one and re-ids it. The
    // union check below is the authority, so a missing row is not fatal
    // unless we cannot resolve the expert at all.
    if (named) {
      if (named.expertProfile.deletedAt) {
        throw new Error("This expert is no longer accepting bookings");
      }
      if (expertUserId && named.expertProfile.userId !== expertUserId) {
        throw new Error(
          "Availability slot does not belong to the specified expert",
        );
      }
    }
    const profileId =
      named?.expertProfile.id ??
      resolvedProfileId ??
      (expertUserId
        ? (
            await tx.expertProfile?.findFirst({
              // The named row got its deletedAt check above; this fallback
              // runs when there is no named row, so it carries its own.
              where: { userId: expertUserId, deletedAt: null },
              select: { id: true },
            })
          )?.id
        : undefined);
    if (!profileId) {
      throw new Error("Availability slot not found");
    }
    resolvedProfileId = profileId;

    const atoms = windowAtoms(slotStart, slotEnd);
    // ScheduleType is exclusive, so only the expert's active arm publishes
    // availability; the loader hands back [] for the dormant one (#1320).
    const { scheduleType, weeklyRows, customRows } =
      await loadPublishedCoverage(tx, profileId, slotStart, slotEnd);
    const uncovered = findUncoveredAtom(atoms, weeklyRows, customRows);

    if (uncovered) {
      // FIX #520 Bug 2: Diagnostic logging for intermittent slot validation failures
      console.error(
        JSON.stringify({
          event: "slot_validation_failed",
          reason: "atom_outside_published_availability",
          scheduleType,
          uncoveredAtomStart: uncovered.start.toISOString(),
          candidateDay: uncovered.day,
          candidateMinutes: uncovered.minutes,
          weeklyRows: weeklyRows.length,
          customRows: customRows.length,
          slotStartISO: data.startsAt,
          slotEndISO: data.endsAt,
          namedWeeklyId: data.availabilityWindowWeeklyId ?? null,
          namedCustomId: data.availabilityWindowCustomId ?? null,
          timestamp: new Date().toISOString(),
        }),
      );
      throw new Error(
        "Selected slot does not fall within the specified availability window",
      );
    }
  } else if (!resolvedProfileId && expertUserId) {
    resolvedProfileId = (
      await tx.expertProfile?.findFirst({
        where: { userId: expertUserId, deletedAt: null },
        select: { id: true },
      })
    )?.id;
  }

  // #1463 — the buyer's own open order for exactly this booking. Resolved once
  // and subtracted from both blocking steps below; see
  // findSelfHoldAppointmentIds for why the exclusion is this narrow.
  const selfHoldAppointmentIds = buyerUserId
    ? await findSelfHoldAppointmentIds(tx, {
        buyerUserId,
        appointmentType: data.appointmentType,
        planId: data.planId,
        paymentGateway: data.paymentGateway,
        organizationId,
        slotStart,
        slotEnd,
        now,
      })
    : [];
  const notSelfHeld: Prisma.AppointmentOccurrenceWhereInput[] =
    selfHoldAppointmentIds.length > 0
      ? [{ NOT: { appointmentId: { in: selfHoldAppointmentIds } } }]
      : [];

  // 1. Check for confirmed overlapping appointments FOR THIS EXPERT ONLY
  // FIX Bug #05: Use canonical overlap predicate that catches all 4 overlap shapes
  // (partial start, partial end, full containment, and exact match)
  // FIX #540: Only check slots belonging to occupied (active) appointments.
  // Cancelled/rejected/expired appointment slots should NOT block new bookings.
  // #1688: Also include ACCEPTED co-host commitments on webinars and classes
  // via buildExpertOccupancyWhere when resolvedProfileId is available.
  const existingBooking = await tx.appointmentOccurrence.findFirst({
    where: {
      AND: [
        holdsTimeDuring({ startsAt: slotStart, endsAt: slotEnd }),
        OCCUPYING_OCCURRENCE_WHERE,
        // #1169 PR 2 — the `{ isTentative: false }` filter that used to sit
        // here hid LIVE tentative holds: an in-flight checkout's hold passed
        // unseen (the exclusion constraint carries the same NOT-isTentative
        // predicate), so two overlapping holds both reached payment and both
        // charged. The occupancy term below is the whole check now — it admits
        // live holds and drops released/expired ones by status, and
        // cleanup-tentative-occurrences bounds any stale remainder. Re-adding a
        // confirmed-only predicate here reopens the double-charge.
        ...(resolvedProfileId && expertUserId
          ? [
              {
                appointment: buildExpertOccupancyWhere(
                  resolvedProfileId,
                  expertUserId,
                  now,
                ),
              },
            ]
          : [
              // Filter by expert — only rows whose booking seats this expert
              // (#1554: the roster is the appointment's participant list).
              ...(expertUserId
                ? [
                    {
                      appointment: {
                        participants: {
                          some: {
                            ...liveParticipant(expertUserId),
                            ...NOT_COLLABORATOR_ROW,
                          },
                        },
                      },
                    },
                  ]
                : []),
              // FIX #540: Only count slots from active/occupied appointments.
              // #1319 — minus dead holds (lapsed DIRECT_CHECKOUT / pay-link windows),
              // so a slot frees the moment its payment window passes rather than
              // when the sweep runs. The JS twin is isOccupiedByLiveAppointment.
              {
                appointment: {
                  AND: [
                    { OR: buildOccupiedAppointmentFilter() },
                    { NOT: buildDeadHoldFilter(now) },
                  ],
                },
              },
            ]),
        // #1463 — the buyer's own live hold on exactly this window and plan is
        // their open order, not another occupant, and the Rec C block below
        // (findReusablePendingOrderPayment) is the path that resumes or
        // supersedes it. Everything else still blocks.
        ...notSelfHeld,
      ],
    },
  });

  if (existingBooking) {
    throw new SlotTakenError();
  }

  // 2. Check for duplicate tentative bookings by the same user FOR THIS EXPERT
  // FIX Bug #05: Use canonical overlap predicate
  //
  // This step once took the caller's LearnerProfile id and compared it to
  // `Payment.userId`, which is a User id, so it could never match and the step
  // never fired. The parameter is the buyer's User id now, which is also the
  // identity the self-hold exclusion needs.
  if (buyerUserId) {
    const recentAttempt = await tx.appointmentOccurrence.findFirst({
      where: {
        AND: [
          { startsAt: { lt: slotEnd } },
          { endsAt: { gt: slotStart } },
          { isTentative: true },
          // Filter by expert — only tentative rows whose booking seats
          // this expert.
          ...(expertUserId
            ? [
                {
                  appointment: {
                    participants: {
                      some: {
                        ...liveParticipant(expertUserId),
                        ...NOT_COLLABORATOR_ROW,
                      },
                    },
                  },
                },
              ]
            : []),
          {
            appointment: {
              payments: {
                some: buildLiveHoldPaymentFilter(buyerUserId, now),
              },
            },
          },
          // #1463 — same exclusion as step 1: telling the buyer to "complete
          // your current payment" while giving them no way to do so is the
          // dead end this issue is about.
          ...notSelfHeld,
        ],
      },
    });

    if (recentAttempt) {
      throw new Error(
        "You already have a pending booking for this time slot. Please complete your current payment or wait a few minutes to try again.",
      );
    }
  }

  // #1319 — the former "max 3 pending attempts per slot" step is gone: since
  // #1169 PR 2 step 1 blocks on ANY live hold, this count could never reach
  // one, let alone three. Do not re-add a per-slot attempt cap here; the hold
  // itself is the cap.

  return { selfHoldAppointmentIds };
}

/**
 * The invariant: one learner, one live session per moment of their calendar.
 *
 * The contention key is the consulee's User id plus the requested window, and
 * nothing in the database enforces it. `occurrence_no_confirmed_overlap` is
 * keyed on `expertProfileId`, so a learner who books two DIFFERENT
 * experts for the same hour is invisible to the only DB-level backstop in
 * the system. This predicate is therefore load-bearing, and it holds only for
 * as long as it is read inside a transaction that WRITES the window: read in a
 * different, already-committed transaction it closes no race, because the rows
 * it refused on are not the rows the next transaction locks.
 *
 * Occupancy is defined by buildOccupiedAppointmentFilter so the answer matches
 * validateNoConflicts exactly — TENTATIVE and CONFIRMED both block.
 *
 * `seatClash` is passed by the 1:1 doors only: over the learner's own class or
 * webinar seat they ask for a confirmation instead of refusing.
 */
export async function assertLearnerHasNoOverlappingSession(
  tx: Tx,
  args: LearnerWindows<SessionWindow>,
  seatClash?: SeatClashAnswer,
): Promise<void> {
  const refusal = await learnerClashRefusal(tx, args, seatClash);
  if (refusal === "SEAT_CLASH_UNCONFIRMED") throw seatClashUnconfirmedError();
  if (refusal) throw learnerOverlapError();
}

/** Whether the learner confirmed booking over a seat they hold. */
interface SeatClashAnswer {
  accepted: boolean;
}

/** Why the learner's own calendar stops the booking, or null when it does not. */
export async function learnerClashRefusal(
  tx: Tx,
  args: LearnerWindows<SessionWindow>,
  seatClash?: SeatClashAnswer,
): Promise<"BUSY" | "SEAT_CLASH_UNCONFIRMED" | null> {
  const clashes = await findLearnerClashes(tx, args);
  if (clashes.length === 0) return null;
  if (!seatClash || clashes.some(({ own }) => !own.isSeat)) return "BUSY";
  return seatClash.accepted ? null : "SEAT_CLASH_UNCONFIRMED";
}

/** The buyer's own calendar is taken at this time: the checkout's existing refusal. */
export function learnerOverlapError(): Error {
  return new Error("You already have a session booked during this time.");
}

type SessionWindow = { startsAt: string | Date; endsAt: string | Date };

type LearnerWindows<W extends SessionWindow> = {
  userId: string;
  windows: readonly W[];
  /** The buyer's own open order for these windows, or the event being bought. */
  selfHoldAppointmentIds: string[];
};

/** The windows that overlap a live session the buyer already holds, in two reads however many are asked. */
export async function findLearnerOverlaps<W extends SessionWindow>(
  tx: Tx,
  args: LearnerWindows<W>,
): Promise<W[]> {
  return (await findLearnerClashes(tx, args)).map(({ window }) => window);
}

/** A booking of the buyer's own that overlaps a window. */
export interface OwnClash {
  appointmentId: string;
  startsAt: Date;
  endsAt: Date;
  /** A class or webinar they only attend, which a 1:1 may be booked over once confirmed. */
  isSeat: boolean;
  /** What that seat is in; null for any other session. */
  seatIn: "webinar" | "class" | null;
}

/** The same overlaps, each with the first of the buyer's own sessions it meets; one that is not a seat comes first. */
export async function findLearnerClashes<W extends SessionWindow>(
  tx: Tx,
  { userId, windows, selfHoldAppointmentIds }: LearnerWindows<W>,
): Promise<{ window: W; own: OwnClash }[]> {
  if (windows.length === 0) return [];
  // An expert buying from another expert is busy on their own calendar too:
  // their hosted sessions and ACCEPTED co-host seats, not only their seats.
  const buyerProfile = await tx.expertProfile.findUnique({
    where: { userId },
    select: { id: true },
  });
  const now = new Date();
  const overlapping = {
    // The buyer's calendar is arbitrated by the same occurrence rule as the
    // expert's (buildExpertOccupancyWhere).
    ...OCCUPYING_OCCURRENCE_WHERE,
    // Each window on its own: a session in the gap between two never matches.
    OR: windows.map((window) =>
      holdsTimeDuring({
        startsAt: new Date(window.startsAt),
        endsAt: new Date(window.endsAt),
      }),
    ),
  } satisfies Prisma.AppointmentOccurrenceWhereInput;
  const conflicts = await tx.appointment.findMany({
    relationLoadStrategy: "join",
    where: {
      AND: [
        buyerProfile
          ? buildExpertOccupancyWhere(buyerProfile.id, userId, now)
          : { OR: buildOccupiedAppointmentFilter() },
        // Parity with step 1 of validateSlotAvailability.
        { NOT: buildDeadHoldFilter(now) },
        // The buyer's own open order is what they are trying to finish paying
        // for, not a competing session on their calendar.
        ...(selfHoldAppointmentIds.length > 0
          ? [{ NOT: { id: { in: selfHoldAppointmentIds } } }]
          : []),
        // The roster keys on User, so this catches conflicts from any org and
        // from bookings with no org at all.
        ...(buyerProfile
          ? []
          : [
              {
                participants: {
                  some: {
                    ...liveParticipant(userId),
                    // A seat whose own payment lapsed no longer holds the buyer's time.
                    NOT: buildDeadSeatFilter(now),
                  },
                },
              },
            ]),
        { occurrences: { some: overlapping } },
      ],
    },
    select: {
      webinarId: true,
      classId: true,
      participants: {
        where: { userId },
        select: { userId: true, role: true, status: true },
      },
      occurrences: {
        where: overlapping,
        orderBy: { startsAt: "asc" },
        select: {
          appointmentId: true,
          startsAt: true,
          endsAt: true,
          ...EXTENSION_READ,
        },
      },
    },
  });
  const busy = conflicts.flatMap((appointment) => {
    const isSeat = isOwnSeat(appointment, userId);
    const seatIn: OwnClash["seatIn"] = appointment.webinarId
      ? "webinar"
      : "class";
    return appointment.occurrences.map((session) => ({
      appointmentId: session.appointmentId,
      startsAt: session.startsAt,
      endsAt: heldUntil(session),
      isSeat,
      seatIn: isSeat ? seatIn : null,
    }));
  });
  return windows.flatMap((window) => {
    const met = busy.filter(
      (session) =>
        session.startsAt < new Date(window.endsAt) &&
        session.endsAt > new Date(window.startsAt),
    );
    const own = met.find((session) => !session.isSeat) ?? met[0];
    return own ? [{ window, own }] : [];
  });
}
