/**
 * A class seat released while the class keeps its sessions keeps paying for the ones it had by then. When one of
 * those is later found not held, by a verdict that is final, the seat is owed its share: once, whichever door
 * finds it, less money already given back towards it, and never past what was paid. Cancelling the class
 * releases every seat still on it; what the expert missed of a cancelled class a person decides.
 */
import type { OccurrenceOutcome, Prisma } from "@prisma/client";

import type { Tx } from "@/lib/prisma";
import { recordSystemEvent } from "@/lib/enterprise/system-events";
import { isFreeCreditIntent } from "@/lib/payments/funding-rail";
import { creditStillUsedPaise } from "@/lib/payments/operations/credit-plan-return";
import { rupees } from "@/lib/payments/operations/owed-refund-failure";
import {
  heldMarkerRefusal,
  stampRefundsOwed,
} from "@/lib/payments/operations/refund-owed";
import {
  OWED_ALREADY_HELD_PREFIX,
  topUpDoorKey,
} from "@/lib/payments/operations/top-up-record";
import {
  REFUNDABLE_BALANCE_SELECT,
  owedBalancePaise,
} from "@/lib/payments/refundable-balance";
import { occurrenceRefundKey } from "./class-sessions";
import {
  isDelivered,
  refundPaidForPaise,
  sessionPrices,
  storedSessionsSold,
} from "./class-series";
import { INCIDENT_UNDATED_SEAT_PREFIX } from "./incident-keys";
import { isNegativeMoneyOutcome } from "./misses";
import {
  goodwillPaise,
  moneyOnlyPaise,
  PLAN_REFUND_SELECT,
} from "./plan-advances";
import {
  LIVE_PARTICIPANT_STATUSES,
  RELEASED_PARTICIPANT_STATUSES,
} from "./participants";
import { queuePartialCreditReturn } from "./plan-late-no-show-refund";
import { refundNamesSession } from "./plan-no-show-rules";
import { seatReleasedAt } from "./seat-history";
import { HOST_ATTRIBUTED_OUTCOMES } from "./session-outcome";

const SESSION_SELECT = {
  id: true,
  ordinal: true,
  startsAt: true,
  endsAt: true,
  completionStatus: true,
  outcome: true,
  outcomeConfirmedAt: true,
  voidedAt: true,
  hostCancelledAt: true,
} satisfies Prisma.AppointmentOccurrenceSelect;
type ClassSession = Prisma.AppointmentOccurrenceGetPayload<{
  select: typeof SESSION_SELECT;
}>;

/** The session found not held, as the door read it before its own write. */
export type RuinedClassSession = {
  id: string;
  appointmentId: string;
  ordinal: number;
  voidedAt: Date | null;
  outcome?: OccurrenceOutcome | null;
  outcomeConfirmedAt?: Date | null;
};

/** When a void became final: its confirmation for a verdict against someone, else the void itself; null before that. */
const finalAt = (s: {
  voidedAt: Date | null;
  outcome?: OccurrenceOutcome | null;
  outcomeConfirmedAt?: Date | null;
}): Date | null =>
  isNegativeMoneyOutcome(s.outcome ?? null)
    ? (s.outcomeConfirmedAt ?? null)
    : s.voidedAt;

const PAYMENT_SELECT = {
  id: true,
  userId: true,
  amountPaise: true,
  paymentIntent: true,
  refundOwedKey: true,
  refundOwedPaise: true,
  refunds: { select: PLAN_REFUND_SELECT },
  disputes: REFUNDABLE_BALANCE_SELECT.disputes,
} satisfies Prisma.PaymentSelect;

const readSeatPayments = (
  tx: Tx,
  appointmentId: string,
  userIds: readonly string[],
) =>
  tx.payment.findMany({
    relationLoadStrategy: "join",
    where: {
      appointmentId,
      paymentStatus: "SUCCEEDED",
      deletedAt: null,
      userId: { in: [...userIds] },
    },
    select: PAYMENT_SELECT,
  });
type SeatPayment = Awaited<ReturnType<typeof readSeatPayments>>[number];

/** The reason on a refund owed because the session itself was ruled not held, not covered by an incident. */
const releasedShareReason = (ruling: OccurrenceOutcome | null) =>
  ruling === "PLATFORM_OUTAGE"
    ? "a class session lost to a platform problem, the share of a seat released after it"
    : "a class session that was not held, the share of a seat released after it";

/** A released seat that had the session and is still owed money for it. */
export type ReleasedSeatShare = {
  paymentId: string;
  userId: string;
  amountPaise: number;
};

/**
 * What one released seat is still owed for session number `ordinal`, found not held. `sessions` are the class's, the
 * ruined one as the door read it. Pure.
 */
export function releasedSeatOutagePaise(args: {
  ordinal: number;
  /** The session the door found not held, whatever its row says yet. */
  ruinedId?: string;
  sold: readonly number[];
  releasedAt: Date;
  sessions: readonly ClassSession[];
  payment: SeatPayment;
  /** Session keys of refunds recorded as still to be paid by hand. */
  heldKeys: readonly string[];
}): number {
  const { ordinal, sold, releasedAt, sessions, payment, heldKeys } = args;
  if (!sold.includes(ordinal)) return 0;
  const carriers = (numbers: ReadonlySet<number>) =>
    new Set(sessions.filter((s) => numbers.has(s.ordinal)).map((s) => s.id));
  /** Started before the release and not finally missed by then, with no make-up held in its place. */
  const had = (n: number) => {
    const rows = sessions.filter((s) => s.ordinal === n);
    return (
      rows.some(
        (s) =>
          s.startsAt <= releasedAt &&
          !s.hostCancelledAt &&
          !missedBy(s) &&
          s.completionStatus !== "CANCELLED" &&
          s.completionStatus !== "RESCHEDULED",
      ) && !rows.some((s) => isDelivered(s, releasedAt) && !isRuined(s))
    );
  };
  const isRuined = (s: ClassSession) =>
    s.id === args.ruinedId ||
    s.outcome === "PLATFORM_OUTAGE" ||
    (s.completionStatus === "VOIDED" && finalAt(s) !== null);
  const missedBy = (s: ClassSession) => {
    const at = finalAt(s);
    return !!s.voidedAt && !!at && at <= releasedAt;
  };
  const ruined = new Set(
    sold.filter(
      (n) =>
        sessions.some((s) => s.ordinal === n && isRuined(s)) &&
        (n === ordinal || had(n)),
    ),
  );
  if (!ruined.has(ordinal) || !had(ordinal)) return 0;

  const live = payment.refunds.filter(
    (r) => r.status === "SUCCEEDED" || r.status === "PENDING",
  );
  const marker = payment.refundOwedKey;
  const paidFor = (numbers: ReadonlySet<number>) => {
    const ids = carriers(numbers);
    const names = (key: string) =>
      [...ids].some((id) => refundNamesSession(key, id));
    return {
      paise: live.reduce(
        (sum, r) => sum + refundPaidForPaise(r, payment.id, names),
        0,
      ),
      waits: [...(marker ? [marker] : []), ...heldKeys].some(names),
    };
  };
  const forThis = paidFor(new Set([ordinal]));
  if (forThis.waits) return 0;

  const paid = Number(payment.amountPaise);
  const prices = sessionPrices(paid, sold);
  const worth = (numbers: Iterable<number>) =>
    [...numbers].reduce((sum, n) => sum + (prices.get(n) ?? 0), 0);
  const advances = live
    .filter((r) => r.createdAt > releasedAt)
    .reduce((sum, r) => sum + moneyOnlyPaise(r), 0);
  const balance = owedBalancePaise(paid, payment);
  const kept = sold.filter((n) =>
    sessions.some(
      (s) => s.ordinal === n && isDelivered(s, releasedAt) && !isRuined(s),
    ),
  );
  const returned = paid - balance - goodwillPaise(live);
  return Math.max(
    0,
    Math.min(
      worth([ordinal]) - forThis.paise,
      worth(ruined) - paidFor(ruined).paise - advances,
      paid - worth(kept) - returned,
      balance,
    ),
  );
}

/** When and by whom the class was cancelled, unknown when no history says so; null while it stands. */
export async function classCancellation(
  tx: Tx,
  appointmentId: string,
): Promise<{ at: Date | undefined; actorUserId: string | null } | null> {
  const cancelled = await tx.class.findFirst({
    where: { appointment: { id: appointmentId }, status: "CANCELLED" },
    select: { id: true },
  });
  if (!cancelled) return null;
  const row = await tx.bookingStatusHistory.findFirst({
    where: {
      entity: "CLASS",
      entityId: cancelled.id,
      toStatus: "CANCELLED",
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: { createdAt: true, actorUserId: true },
  });
  return { at: row?.createdAt, actorUserId: row?.actorUserId ?? null };
}

/**
 * The released seats still owed for `occ`, just found not held by a final verdict; a credit seat's share is queued for an operator
 * here, and so is a seat with no recorded release time. The caller holds the class's payments
 * (`lockBookingPayments`), except for a price asked with `write: false`, which queues nothing.
 */
export async function releasedSeatsOwed(
  tx: Tx,
  occ: RuinedClassSession,
  { write = true }: { write?: boolean } = {},
): Promise<ReleasedSeatShare[]> {
  const cancelled = await classCancellation(tx, occ.appointmentId);
  const seats = await tx.appointmentParticipant.findMany({
    where: {
      appointmentId: occ.appointmentId,
      role: "LEARNER",
      status: {
        in: [
          ...RELEASED_PARTICIPANT_STATUSES,
          ...(cancelled ? LIVE_PARTICIPANT_STATUSES : []),
        ],
      },
    },
    select: {
      id: true,
      userId: true,
      paymentId: true,
      status: true,
      sessionsSold: true,
    },
  });
  if (seats.length === 0) return [];
  const payments = await readSeatPayments(
    tx,
    occ.appointmentId,
    seats.map((s) => s.userId),
  );
  const bought = seats.flatMap((seat) => {
    const payment = payments.find(
      (p) =>
        p.id === seat.paymentId ||
        (seat.paymentId === null && p.userId === seat.userId),
    );
    return payment ? [{ seat, payment, sold: storedSessionsSold(seat) }] : [];
  });
  if (bought.length === 0) return [];
  const released = await seatReleasedAt(
    tx,
    bought.map((b) => b.seat.id),
  );
  const rows = await tx.appointmentOccurrence.findMany({
    where: { appointmentId: occ.appointmentId, isTentative: false },
    select: SESSION_SELECT,
  });
  const sessions = rows.map((s) =>
    s.id === occ.id
      ? {
          ...s,
          voidedAt: occ.voidedAt,
          outcome: occ.outcome ?? null,
          outcomeConfirmedAt: occ.outcomeConfirmedAt ?? null,
        }
      : s,
  );
  const held = await tx.systemEvent.findMany({
    where: {
      OR: bought.map(({ payment }) => ({
        correlationId: {
          startsWith: `${OWED_ALREADY_HELD_PREFIX}${payment.id}:`,
        },
      })),
    },
    select: { correlationId: true },
  });
  const owed: ReleasedSeatShare[] = [];
  for (const { seat, payment, sold } of bought) {
    // A door that cancels the class may leave its seats live: they left with it.
    const releasedAt = LIVE_PARTICIPANT_STATUSES.includes(seat.status)
      ? cancelled?.at
      : released.get(seat.id);
    const share = (amountPaise: number) => ({
      paymentId: payment.id,
      userId: payment.userId,
      amountPaise,
    });
    if (!releasedAt) {
      if (write && sold.includes(occ.ordinal)) {
        await reportUndatedSeat(tx, occ, payment, sold);
      }
      continue;
    }
    const credit =
      Number(payment.amountPaise) === 0 &&
      isFreeCreditIntent(payment.paymentIntent);
    const amountPaise = releasedSeatOutagePaise({
      ordinal: occ.ordinal,
      ruinedId: occ.id,
      sold,
      releasedAt,
      sessions,
      // Credit has no cash price; a notional one says whether the session was left short.
      payment: credit
        ? { ...payment, amountPaise: sold.length * 10_000, refunds: [] }
        : payment,
      heldKeys: held.flatMap(
        (e) => topUpDoorKey(e.correlationId ?? "", payment.id) ?? [],
      ),
    });
    if (amountPaise <= 0) continue;
    if (!credit) {
      owed.push(share(amountPaise));
    } else if (write && (await creditStillUsedPaise(tx, payment.id)) > 0) {
      // Referral credit cannot be split.
      await queuePartialCreditReturn(tx, {
        paymentId: payment.id,
        appointmentId: occ.appointmentId,
        occurrenceId: occ.id,
        sessionsTotal: sold.length,
      });
    }
  }
  return owed;
}

/**
 * One ops item for a released seat whose release time was never recorded: whether the share it was released with
 * kept this session cannot be told, so nothing is paid and a person decides. Written once per seat and session.
 */
async function reportUndatedSeat(
  tx: Tx,
  occ: RuinedClassSession,
  payment: SeatPayment,
  sold: readonly number[],
): Promise<void> {
  const paid = Number(payment.amountPaise);
  const unitPaise = Math.min(
    sessionPrices(paid, sold).get(occ.ordinal) ?? 0,
    owedBalancePaise(paid, payment),
  );
  const correlationId = `${INCIDENT_UNDATED_SEAT_PREFIX}${occ.id}:${payment.id}`;
  if (
    unitPaise <= 0 ||
    (await tx.systemEvent.findFirst({
      where: { correlationId },
      select: { id: true },
    }))
  ) {
    return;
  }
  await recordSystemEvent({
    db: tx,
    strict: true,
    category: "BOOKING",
    severity: "WARN",
    message: `A session of a class seat was lost, and the seat was released before release times were recorded; nothing was refunded. Refund its ${rupees(unitPaise)} by hand only if the seat's refund at its release kept this session`,
    context: {
      occurrenceId: occ.id,
      appointmentId: occ.appointmentId,
      paymentId: payment.id,
      unitPaise,
    },
    correlationId,
  });
}

/** Stamps each share as its payment's owed refund; the shares another door's owed refund stands in front of. */
export async function stampReleasedSeats(
  tx: Tx,
  shares: readonly ReleasedSeatShare[],
  as: { key: (share: ReleasedSeatShare) => string; reason: string },
): Promise<ReleasedSeatShare[]> {
  if (shares.length === 0) return [];
  const stamped = await stampRefundsOwed(
    tx,
    shares.map((s) => ({
      paymentId: s.paymentId,
      amountPaise: s.amountPaise,
      key: as.key(s),
      reason: as.reason,
    })),
  );
  if (stamped === shares.length) return [];
  const rows = await tx.payment.findMany({
    where: { id: { in: shares.map((s) => s.paymentId) } },
    select: { id: true, refundOwedKey: true },
  });
  const keyOf = new Map(rows.map((r) => [r.id, r.refundOwedKey]));
  return shares.filter((s) => keyOf.get(s.paymentId) !== as.key(s));
}

/**
 * In the transaction that made a class session's void final, by the attendance verdict, its confirmation or a person's
 * ruling: each released seat that had it is owed its share under the session's key; the owed-refund sweep sends them.
 * Another refund still owed on a payment goes first: this throws its refusal, so nothing of the verdict is written and
 * it is tried again. A cancelled class's session the expert missed is a person's to decide (`settleCancelledClassMissTx`).
 */
export async function oweReleasedSeats(
  tx: Tx,
  occ: RuinedClassSession,
  ruling: OccurrenceOutcome | null,
): Promise<void> {
  if (
    ruling &&
    HOST_ATTRIBUTED_OUTCOMES.includes(ruling) &&
    (await classCancellation(tx, occ.appointmentId))
  ) {
    return;
  }
  const [blocked] = await stampReleasedSeats(
    tx,
    await releasedSeatsOwed(tx, occ),
    {
      key: ({ paymentId }) => occurrenceRefundKey(occ.id, paymentId),
      reason: releasedShareReason(ruling),
    },
  );
  if (blocked) {
    throw await heldMarkerRefusal(
      tx,
      blocked.paymentId,
      { occurrenceId: occ.id },
      "session",
    );
  }
}
