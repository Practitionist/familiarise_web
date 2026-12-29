import type { Tx } from "@/lib/prisma";
import { notSettledElsewhereWhere } from "@/lib/payments/webhooks/auto-refund-marker";
import {
  HISTORY_FROM_CREATED,
  HISTORY_FROM_UNKNOWN,
} from "@/lib/booking/transitions";
import {
  appendSeatHistory,
  type SeatHistoryNote,
  type SeatHistoryReason,
} from "@/lib/booking/seat-history";
import type {
  ParticipantRole,
  ParticipantStatus,
  Prisma,
} from "@prisma/client";

/**
 * #1319 A9 / #1554 — AppointmentParticipant is the ONLY participant list.
 *
 * Every creation path records the participant edge here, in the SAME
 * transaction, and every roster or capacity read goes through
 * `liveParticipant` below: the per-occurrence user join is gone (#1554), so a
 * released seat is a CANCELLED/REFUNDED row rather than a disconnect. The
 * pre-MVP reset starts from clean data, so the table is never backfilled.
 *
 * All writes are idempotent by construction (createMany skipDuplicates on the
 * (appointmentId, userId) unique, a takeover of a staff row, which is never a
 * seat, then a revive of terminal rows; guarded
 * updateMany for status through `transitionParticipant`), so a checkout retry
 * or a webhook redelivery cannot 409 here.
 */

export interface ParticipantEntry {
  userId: string;
  role: ParticipantRole;
  status?: ParticipantStatus;
  paymentId?: string | null;
}

type ParticipantTx = Pick<Tx, "appointmentParticipant">;
/** A seat write that may append SEAT history on the same transaction. */
type SeatTx = Pick<Tx, "appointmentParticipant" | "bookingStatusHistory">;

/** An event checkout's seat history: who acted, and how a revive of a released seat reads. */
export interface SeatRegistration {
  actorUserId: string;
  /** `rejoined` when the earlier seat was registered and left; `registered` after a lapsed hold. */
  reviveReason: SeatHistoryReason;
  /** The released status the revive expects; a classification that read the seat narrows it. */
  reviveFromIn?: ParticipantStatus[];
}

export async function recordParticipants(
  tx: SeatTx,
  appointmentId: string,
  entries: ParticipantEntry[],
  opts: {
    organizationId?: string | null;
    status?: ParticipantStatus;
    /** Set by the event checkouts only: a 1:1 booking writes no seat history. */
    seatRegistration?: SeatRegistration;
    /** The instant the checkout decided the sale on; the hold this write opens starts there. */
    holdStartedAt?: Date;
  } = {},
): Promise<void> {
  if (entries.length === 0) return;
  // Dedupe on userId: an expert booking their own slot as learner is
  // rejected upstream, but the join accepts one user once and so must we.
  const seen = new Set<string>();
  // The hold this write starts: a new seat, a staff row taken over, or a released seat bought again.
  const holdStartedAt = opts.holdStartedAt ?? new Date();
  const data = entries
    .filter((e) => (seen.has(e.userId) ? false : (seen.add(e.userId), true)))
    .map((e) => ({
      appointmentId,
      userId: e.userId,
      role: e.role,
      status: e.status ?? opts.status ?? "HELD",
      paymentId: e.paymentId ?? null,
      organizationId: opts.organizationId ?? null,
      holdStartedAt,
    }));
  // A HELD seat is a checkout, not a registration: its capture records it.
  const registration = data.some((row) => row.status !== "HELD")
    ? opts.seatRegistration
    : undefined;
  let inserted: Set<string> | null = null;
  if (registration) {
    const rows = await tx.appointmentParticipant.createManyAndReturn({
      data,
      skipDuplicates: true,
      select: { id: true, userId: true, role: true, status: true },
    });
    inserted = new Set(rows.map((row) => row.userId));
    await appendSeatHistory(
      tx,
      rows
        .filter((row) => row.role === "LEARNER" && row.status !== "HELD")
        .map((row) => ({
          participantId: row.id,
          appointmentId,
          fromStatus: HISTORY_FROM_CREATED,
          toStatus: row.status,
        })),
      { reason: "registered", actorUserId: registration.actorUserId },
    );
  } else {
    await tx.appointmentParticipant.createMany({ data, skipDuplicates: true });
  }
  // A staff row is not a seat. A seat or host entry written for its user takes
  // the row over in any status and starts it again as a new row would be.
  for (const row of data) {
    if (row.role === "COLLABORATOR" || inserted?.has(row.userId)) continue;
    const takenOver = await transitionParticipant(
      tx,
      { appointmentId, userId: row.userId, role: "COLLABORATOR" },
      row.status,
      {
        fromIn: [
          ...LIVE_PARTICIPANT_STATUSES,
          ...RELEASED_PARTICIPANT_STATUSES,
        ],
        data: {
          role: row.role,
          paymentId: row.paymentId,
          organizationId: row.organizationId,
          refundWindowHours: null,
          sessionsPurchased: null,
          sessionsSold: [],
          createdAt: holdStartedAt,
          holdStartedAt,
        },
      },
    );
    // A learner seat that took over a staff row starts its history as a new seat would.
    if (takenOver > 0 && registration && row.role === "LEARNER") {
      inserted?.add(row.userId);
      await recordTakeoverRegistration(tx, appointmentId, row, registration);
    }
  }
  // A seat released earlier (CANCELLED/REFUNDED) and bought again is the same
  // (appointmentId, userId) row, so skipDuplicates alone would leave it dead.
  // The revive is the one edge out of a released status, so it widens the
  // from-set explicitly rather than living in the map (#1846 SM-B9). #1852 —
  // the revived seat takes the new purchase's payer org. A removed seat never
  // revives: its block is lifted first.
  for (const row of data) {
    if (inserted?.has(row.userId)) continue;
    await transitionParticipant(
      tx,
      { appointmentId, userId: row.userId, removedByUserId: null },
      row.status,
      {
        fromIn: registration?.reviveFromIn ?? RELEASED_PARTICIPANT_STATUSES,
        // The first attempt's createdAt stays for audit; the paid hold dates the seat from here.
        data: {
          role: row.role,
          paymentId: row.paymentId,
          organizationId: row.organizationId,
          holdStartedAt,
        },
        ...(registration && row.status !== "HELD"
          ? {
              history: {
                reason: registration.reviveReason,
                actorUserId: registration.actorUserId,
              },
            }
          : {}),
      },
    );
  }
}

/** The `registered` SEAT row of a learner seat that took over a staff row on a free registration. */
async function recordTakeoverRegistration(
  tx: SeatTx,
  appointmentId: string,
  row: { userId: string; status: ParticipantStatus },
  registration: SeatRegistration,
): Promise<void> {
  if (row.status === "HELD") return;
  const seat = await tx.appointmentParticipant.findFirst({
    where: { appointmentId, userId: row.userId },
    select: { id: true },
  });
  if (!seat) return;
  await appendSeatHistory(
    tx,
    [
      {
        participantId: seat.id,
        appointmentId,
        fromStatus: HISTORY_FROM_CREATED,
        toStatus: row.status,
      },
    ],
    { reason: "registered", actorUserId: registration.actorUserId },
  );
}

/** Statuses under which a participant row still holds its seat. The seat is per
 * appointment, so ATTENDED means "attended at least one session" and stays live. */
export const LIVE_PARTICIPANT_STATUSES: ParticipantStatus[] = [
  "HELD",
  "CONFIRMED",
  "ATTENDED",
];

/** Statuses that mean the seat was given back; the old m:n "disconnect". */
export const RELEASED_PARTICIPANT_STATUSES: ParticipantStatus[] = [
  "CANCELLED",
  "REFUNDED",
];

/** Statuses a seat reaches only in the commit that settles its payment, or with no payment at all. */
export const PAID_PARTICIPANT_STATUSES: ParticipantStatus[] = [
  "CONFIRMED",
  "ATTENDED",
];

/**
 * A seat holding a fulfilled entitlement, what a group-event room admits: a confirmed seat
 * with a SUCCEEDED payment or none, or a HELD seat whose capture settled and is not being returned.
 */
export function paidParticipant(
  userId?: string,
): Prisma.AppointmentParticipantWhereInput {
  return {
    ...(userId ? { userId } : {}),
    OR: [
      {
        status: { in: PAID_PARTICIPANT_STATUSES },
        OR: [
          { paymentId: null },
          { payment: { is: { paymentStatus: "SUCCEEDED" } } },
        ],
      },
      {
        status: "HELD",
        payment: {
          is: {
            AND: [
              {
                paymentStatus: "SUCCEEDED",
                refundOwedKey: null,
                refunds: { none: { status: { in: ["PENDING", "SUCCEEDED"] } } },
              },
              // Every capture parked as an unapplied receipt carries one of these markers.
              notSettledElsewhereWhere,
            ],
          },
        },
      },
    ],
  };
}

/** The roster predicate: `participants: { some: liveParticipant(userId) }`. */
export function liveParticipant(
  userId?: string,
): Prisma.AppointmentParticipantWhereInput {
  return {
    ...(userId ? { userId } : {}),
    status: { in: LIVE_PARTICIPANT_STATUSES },
  };
}

/** A live learner seat. The host's row and a staff row are never one. */
export function liveLearnerSeat(): Prisma.AppointmentParticipantWhereInput {
  return { ...liveParticipant(), role: "LEARNER" };
}

/** The learner side of a session's verdict: a live seat, or the seat a plan's cancel released while the session waited for it. */
export function learnerSeatForVerdict(): Prisma.AppointmentParticipantWhereInput {
  return {
    role: "LEARNER",
    OR: [
      liveParticipant(),
      {
        status: "CANCELLED",
        appointment: { mentorship: { status: "CANCELLED" } },
      },
    ],
  };
}

/**
 * A collaborator's own participant row is history: it opens no room or chat
 * and counts as nobody. Gates and counts spread this into their seat filter.
 */
export const NOT_COLLABORATOR_ROW = {
  role: { not: "COLLABORATOR" },
} satisfies Prisma.AppointmentParticipantWhereInput;

/** An account that may sign in: not erased, not banned, and past the end of any suspension. */
export const accountInStanding = () =>
  ({
    erasedAt: null,
    OR: [{ banned: false }, { banExpires: { lte: new Date() } }],
  }) satisfies Prisma.UserWhereInput;

/** Release one user's seat on the appointments `where` selects (#1554). */
export async function releaseParticipant(
  tx: SeatTx,
  where: Prisma.AppointmentParticipantWhereInput,
  opts: Pick<TransitionOptions, "fromIn" | "data" | "history"> = {},
): Promise<number> {
  return transitionParticipant(tx, where, "CANCELLED", opts);
}

/**
 * #1846 SM-B9 — the participant lifecycle, keyed by TARGET like every map in
 * `lib/booking/transitions.ts`: `PARTICIPANT_ALLOWED_FROM[to]` lists the only
 * statuses a row may be in when it moves to `to`. Before this the status was a
 * bare updateMany over a caller-supplied WHERE, so a cancel sweep rewrote a
 * seat already REFUNDED back to CANCELLED and the seat's money trail read
 * wrong.
 *
 * HELD is entry-only: a released seat bought again is `recordParticipants`'
 * revive, which widens the from-set explicitly. REFUNDED is terminal. A
 * refund may land after a cancel released the seat, so CANCELLED → REFUNDED
 * is legal and the reverse is not.
 */
export const PARTICIPANT_ALLOWED_FROM: Record<
  ParticipantStatus,
  ParticipantStatus[]
> = {
  HELD: [],
  CONFIRMED: ["HELD"],
  ATTENDED: ["CONFIRMED"],
  CANCELLED: LIVE_PARTICIPANT_STATUSES,
  REFUNDED: [...LIVE_PARTICIPANT_STATUSES, "CANCELLED"],
};

interface TransitionOptions {
  /** Narrow or widen the from-set for a flow-specific edge. */
  fromIn?: ParticipantStatus[];
  data?: Omit<Prisma.AppointmentParticipantUncheckedUpdateManyInput, "status">;
  /**
   * A SEAT history row per moved learner seat on a webinar or class, in the same
   * transaction. With one from-status the caller must pass it for event seats only;
   * with several, the pre-read keeps only event learner seats.
   */
  history?: SeatHistoryNote;
}

/**
 * Move every participant row `where` selects to `to`, but only rows whose
 * status is in the allowed-from set. The set is ANDed with the caller's WHERE,
 * never merged into it, so a caller that already narrows (a capture confirms
 * `status: "HELD"` only) keeps its narrower set, and a caller that forgot to
 * narrow still cannot make an illegal move.
 *
 * Sweep semantics: matching zero rows is a normal answer (nothing live left,
 * or the row already moved), so this returns the count and never throws.
 */
export async function transitionParticipant(
  tx: SeatTx,
  where: Prisma.AppointmentParticipantWhereInput,
  to: ParticipantStatus,
  opts: TransitionOptions = {},
): Promise<number> {
  const fromIn = opts.fromIn ?? PARTICIPANT_ALLOWED_FROM[to];
  const casWhere = { AND: [where, { status: { in: fromIn } }] };
  if (!opts.history) {
    const res = await tx.appointmentParticipant.updateMany({
      where: casWhere,
      data: { status: to, ...opts.data },
    });
    return res.count;
  }
  return (
    await moveSeatsWithHistory(
      tx,
      casWhere,
      to,
      fromIn,
      opts.data,
      opts.history,
    )
  ).count;
}

const EVENT_LEARNER_SEAT = {
  role: "LEARNER",
  appointment: { appointmentType: { in: ["WEBINAR", "CLASS"] } },
} satisfies Prisma.AppointmentParticipantWhereInput;

/**
 * The CAS plus its SEAT rows. The from-status is read first only when the
 * from-set has several values; a pre-read that finds no event learner seat (a
 * 1:1 booking) moves the rows with the plain CAS and writes nothing.
 */
async function moveSeatsWithHistory(
  tx: SeatTx,
  casWhere: Prisma.AppointmentParticipantWhereInput,
  to: ParticipantStatus,
  fromIn: ParticipantStatus[],
  data: TransitionOptions["data"],
  note: SeatHistoryNote,
): Promise<{ count: number; seats: { userId: string; role: string }[] }> {
  const pinnedFrom = fromIn.length === 1 ? fromIn[0] : null;
  const before =
    fromIn.length === 1
      ? null
      : new Map(
          (
            await tx.appointmentParticipant.findMany({
              where: { AND: [casWhere, EVENT_LEARNER_SEAT] },
              select: { id: true, status: true },
            })
          ).map((row) => [row.id, row.status as string]),
        );
  if (before?.size === 0) {
    const res = await tx.appointmentParticipant.updateMany({
      where: casWhere,
      data: { status: to, ...data },
    });
    return { count: res.count, seats: [] };
  }
  const moved = await tx.appointmentParticipant.updateManyAndReturn({
    where: casWhere,
    data: { status: to, ...data },
    select: { id: true, appointmentId: true, userId: true, role: true },
  });
  await appendSeatHistory(
    tx,
    moved
      .filter((row) => (before ? before.has(row.id) : row.role === "LEARNER"))
      .map((row) => ({
        participantId: row.id,
        appointmentId: row.appointmentId,
        // A row that entered the from-set after the pre-read keeps its move, marked unknown.
        fromStatus: pinnedFrom ?? before?.get(row.id) ?? HISTORY_FROM_UNKNOWN,
        toStatus: to,
      })),
    note,
    note.at,
  );
  return { count: moved.length, seats: moved };
}

/** `transitionParticipant` that returns the client seats it moved, for a caller that acts on exactly those. */
export async function transitionParticipantSeats(
  tx: SeatTx,
  where: Prisma.AppointmentParticipantWhereInput,
  to: ParticipantStatus,
  history?: SeatHistoryNote,
): Promise<string[]> {
  const casWhere = {
    AND: [where, { status: { in: PARTICIPANT_ALLOWED_FROM[to] } }],
  };
  const moved = history
    ? (
        await moveSeatsWithHistory(
          tx,
          casWhere,
          to,
          PARTICIPANT_ALLOWED_FROM[to],
          undefined,
          history,
        )
      ).seats
    : await tx.appointmentParticipant.updateManyAndReturn({
        where: casWhere,
        data: { status: to },
        select: { userId: true, role: true },
      });
  return moved.filter((p) => p.role === "LEARNER").map((p) => p.userId);
}

/** Stamp the Payment that funded every participant row of one appointment. */
export async function linkParticipantsToPayment(
  tx: ParticipantTx,
  appointmentId: string,
  paymentId: string,
  userId?: string,
): Promise<void> {
  await tx.appointmentParticipant.updateMany({
    where: { appointmentId, paymentId: null, ...(userId ? { userId } : {}) },
    data: { paymentId },
  });
}

/**
 * #1852 — which org a user's feedback or support thread on this appointment
 * belongs to. A webinar or class seats B2C attendees and members of several
 * orgs at once, so for an attendee it is the org on THEIR OWN seat (null for a
 * B2C seat), never the host's: a public attendee's rating must not move the
 * host org's quality score, and a sponsor must see feedback on the seats it
 * paid for elsewhere. Anyone without an attendee seat there (the deliverer,
 * staff, an org operator) keeps the appointment's org, as do 1:1 kinds, whose
 * appointment org already is the payer's.
 */
export async function seatOrganizationId(
  tx: ParticipantTx,
  appointment: {
    id: string;
    appointmentType: string;
    organizationId: string | null;
  },
  userId: string,
): Promise<string | null> {
  if (
    appointment.appointmentType !== "WEBINAR" &&
    appointment.appointmentType !== "CLASS"
  ) {
    return appointment.organizationId;
  }
  const seat = await tx.appointmentParticipant.findUnique({
    where: { appointmentId_userId: { appointmentId: appointment.id, userId } },
    select: { role: true, organizationId: true },
  });
  return seat?.role === "LEARNER"
    ? seat.organizationId
    : appointment.organizationId;
}
