import { oneAtSessionPrice } from "@/lib/payments/billing/paid-by-member";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import type { PrismaLike } from "@/lib/prisma";
import {
  CLASS_ENDED_EARLY_REASON,
  heldWhenEnded,
} from "./class-end-early-rules";
import {
  CLASS_END_REFUND_KEY_PREFIX,
  incidentSessionOf,
  ownSessionOf,
  refundPaidForPaise,
  refundSettlesPaise,
  SEAT_SHARE_REFUND_KEY_PREFIX,
  sessionPrices,
  type SessionRefund,
} from "./class-series";
import { expertAbsentSessionOf } from "./expert-absent-refund";
import { LIVE_PARTICIPANT_STATUSES } from "./participants";
import { SESSION_REFUND_FAILED_PREFIX } from "@/lib/payments/operations/owed-refund-failure";

const FAILED_SESSION = z.object({
  paymentId: z.string(),
  occurrenceId: z.string(),
});

/** A refund key without the suffix a restored credit adds to it. */
export const keyBase = (key: string) => key.split(":restored:")[0];

/** The occurrence a refund key of this payment returns one session for: its own session key or an incident's; else null. */
export function sessionKeyOccurrence(
  key: string,
  paymentId: string,
): string | null {
  const own = ownSessionOf(key);
  if (own) return own.paymentId === paymentId ? own.occurrenceId : null;
  return incidentSessionOf(key);
}

/** The occurrence a refund or marker key of this payment pays for, an operator's expert-absent ruling included; else null. */
export const sessionNamedBy = (key: string, paymentId: string) =>
  sessionKeyOccurrence(key, paymentId) ?? expertAbsentSessionOf(key);

/** Whether two keys of a payment name one obligation: the same key, or one session number, its original and make-ups alike. */
export async function namesSameObligation(
  db: Pick<PrismaLike, "appointmentOccurrence">,
  paymentId: string,
  keyA: string,
  keyB: string,
): Promise<boolean> {
  if (keyBase(keyA) === keyBase(keyB)) return true;
  const ids = [keyA, keyB].flatMap(
    (key) => sessionNamedBy(key, paymentId) ?? [],
  );
  if (ids.length < 2) return false;
  if (ids[0] === ids[1]) return true;
  const [a, b] = await db.appointmentOccurrence.findMany({
    where: { id: { in: ids } },
    select: { appointmentId: true, ordinal: true },
  });
  return !!a && a.appointmentId === b?.appointmentId && a.ordinal === b.ordinal;
}

/** A payment's owed marker and live refunds, as {@link paymentReturnsSession} reads them. */
export const SESSION_RETURNS_SELECT = {
  refundOwedKey: true,
  refunds: {
    where: { status: { notIn: ["FAILED", "CANCELLED"] } },
    select: { dedupeKey: true, amountPaise: true, metadata: true },
  },
} satisfies Prisma.PaymentSelect;

type SessionReturns = {
  id: string;
  refundOwedKey: string | null;
  refunds: readonly SessionRefund[];
};

/** One occurrence that carried a session number of a class. */
export const CARRIER_SELECT = {
  id: true,
  ordinal: true,
  completionStatus: true,
  voidedAt: true,
} satisfies Prisma.AppointmentOccurrenceSelect;

type Carrier = Prisma.AppointmentOccurrenceGetPayload<{
  select: typeof CARRIER_SELECT;
}>;

/** The occurrences that ever carried each session number of a class. */
const readCarriers = (db: PrismaLike, appointmentId: string) =>
  db.appointmentOccurrence.findMany({
    where: { appointmentId },
    select: CARRIER_SELECT,
  });

/** What pays a class's end on one payment: the end's own refund, or a person's from the row it left. */
const paysClassEnd = (key: string) =>
  [CLASS_END_REFUND_KEY_PREFIX, SEAT_SHARE_REFUND_KEY_PREFIX].some((prefix) =>
    key.startsWith(prefix),
  );

/**
 * Whether a payment of the class got a session number back, or is owed it, with the refund of a class its host ended
 * early: all it had not held by then, in one sum that names no session. A number whose own refund failed after the
 * end is not in it.
 */
export async function readReturnedByEarlyEnd(
  db: PrismaLike,
  appointmentId: string,
  payments: readonly SessionReturns[],
  carriers: readonly Carrier[],
): Promise<(paymentId: string, ordinal: number) => boolean> {
  const paid = new Set(
    payments
      .filter(
        (p) =>
          (!!p.refundOwedKey && paysClassEnd(p.refundOwedKey)) ||
          p.refunds.some((r) => refundPaidForPaise(r, p.id, paysClassEnd) > 0),
      )
      .map((p) => p.id),
  );
  if (paid.size === 0) return () => false;
  const end = await db.bookingStatusHistory.findFirst({
    where: { appointmentId, entity: "CLASS", reason: CLASS_ENDED_EARLY_REASON },
    select: { createdAt: true },
  });
  if (!end) return () => false;
  const { createdAt: endedAt } = end;
  const failedLater = await db.systemEvent.findMany({
    where: {
      correlationId: { startsWith: SESSION_REFUND_FAILED_PREFIX },
      createdAt: { gt: endedAt },
      OR: carriers.map((c) => ({
        context: { path: ["occurrenceId"], equals: c.id },
      })),
    },
    select: { context: true },
  });
  const owedAlone = failedLater.flatMap((e) => {
    const failed = FAILED_SESSION.safeParse(e.context);
    return failed.success ? [failed.data] : [];
  });
  return (paymentId, ordinal) => {
    if (!paid.has(paymentId)) return false;
    const own = carriers.filter((c) => c.ordinal === ordinal);
    return !own.some(
      (c) =>
        heldWhenEnded(c, endedAt) ||
        owedAlone.some(
          (f) => f.paymentId === paymentId && f.occurrenceId === c.id,
        ),
    );
  };
}

/**
 * What one sold class session still owes its payment: its price less the parts
 * hand refunds paid of it, and nothing once a door settled it or its refund is
 * owed. A session settled at the plain floor leaves the remainder its number
 * carried to the next one returned, so the sessions refunded one by one always
 * add up to the price and never pass it. The caller caps it at the balance. Pure.
 */
export function sessionOutstandingPaise(args: {
  payment: Parameters<typeof paymentReturnsSession>[0] & {
    amountPaise: number | bigint;
  };
  sessionsSold: readonly number[];
  ordinal: number;
  carriers: readonly { id: string; ordinal: number }[];
  /** The asking door's own key, whose earlier refund it replays. */
  exceptKey?: string;
}): number {
  const { payment, ordinal } = args;
  const prices = sessionPrices(payment.amountPaise, args.sessionsSold);
  const price = prices.get(ordinal);
  const idsOf = (n: number) =>
    new Set(args.carriers.filter((c) => c.ordinal === n).map((c) => c.id));
  if (
    price === undefined ||
    paymentReturnsSession(payment, idsOf(ordinal), args.exceptKey)
  ) {
    return 0;
  }
  const paidFor = (n: number) => {
    const ids = idsOf(n);
    const names = (key: string) =>
      ids.has(sessionKeyOccurrence(key, payment.id) ?? "");
    const sum = (of: typeof refundPaidForPaise) =>
      payment.refunds.reduce((paise, r) => paise + of(r, payment.id, names), 0);
    const settled = sum(refundSettlesPaise);
    return { settled, part: sum(refundPaidForPaise) - settled };
  };
  const floor = Math.min(...prices.values());
  const leftByOthers = [...prices].reduce((left, [n, worth]) => {
    if (n === ordinal) return left;
    const { settled, part } = paidFor(n);
    return settled > 0 && settled + part >= floor
      ? left + worth - settled - part
      : left;
  }, 0);
  return Math.max(0, price + Math.max(0, leftByOthers) - paidFor(ordinal).part);
}

/** Whether a hand refund paid a part of a session any of `carried` ran or missed. Pure. */
export function paidSessionPart(
  payment: { id: string; refunds: readonly SessionRefund[] },
  carried: ReadonlySet<string>,
): boolean {
  const names = (key: string) =>
    carried.has(sessionKeyOccurrence(key, payment.id) ?? "");
  return payment.refunds.some(
    (r) =>
      refundPaidForPaise(r, payment.id, names) >
      refundSettlesPaise(r, payment.id, names),
  );
}

/** The session numbers the payment's seat was sold. */
async function sessionsSoldFor(
  db: PrismaLike,
  appointmentId: string,
  payment: { id: string; userId: string },
): Promise<readonly number[]> {
  const seat = await db.appointmentParticipant.findFirst({
    where: {
      appointmentId,
      OR: [
        { paymentId: payment.id },
        { paymentId: null, userId: payment.userId },
      ],
    },
    select: { sessionsSold: true },
  });
  return seat?.sessionsSold ?? [];
}

/** {@link sessionOutstandingPaise} read on `db`, and whether a hand refund already paid a part of the session. */
export async function readSessionShare(
  db: PrismaLike,
  args: {
    appointmentId: string;
    paymentId: string;
    ordinal: number;
    exceptKey?: string;
  },
): Promise<{ outstandingPaise: number; partPaid: boolean }> {
  const carriers = await readCarriers(db, args.appointmentId);
  const row = await db.payment.findUnique({
    where: { id: args.paymentId },
    select: {
      id: true,
      userId: true,
      amountPaise: true,
      paymentIntent: true,
      ...SESSION_RETURNS_SELECT,
    },
  });
  const payment = await oneAtSessionPrice(db, row);
  if (!payment) return { outstandingPaise: 0, partPaid: false };
  const sessionsSold = await sessionsSoldFor(db, args.appointmentId, payment);
  const carried = carriers.filter((c) => c.ordinal === args.ordinal);
  const returnedByEnd = await readReturnedByEarlyEnd(
    db,
    args.appointmentId,
    [payment],
    carriers,
  );
  return {
    outstandingPaise: returnedByEnd(payment.id, args.ordinal)
      ? 0
      : sessionOutstandingPaise({
          ...args,
          payment,
          sessionsSold,
          carriers,
        }),
    partPaid: paidSessionPart(payment, new Set(carried.map((c) => c.id))),
  };
}

/**
 * Whether the payment already got back, or still owes, its class session number `ordinal`: a live refund, the part of
 * a hand refund recorded as settling it, or its owed marker, under the key of any occurrence that ever carried that
 * number, the original and every make-up alike. A recorded part of it (`paysSession`) leaves the rest owed. `exceptKey`, the asking door's own key, is left out so its retry replays.
 */
export async function sessionNumberRefunded(
  db: PrismaLike,
  args: {
    appointmentId: string;
    paymentId: string;
    ordinal: number;
    exceptKey?: string;
    /** The asking refund is the drive of the owed marker under `exceptKey`. */
    drivesMarker?: boolean;
  },
): Promise<boolean> {
  const carriers = await db.appointmentOccurrence.findMany({
    where: { appointmentId: args.appointmentId, ordinal: args.ordinal },
    select: CARRIER_SELECT,
  });
  const payment = await db.payment.findUnique({
    where: { id: args.paymentId },
    select: { id: true, ...SESSION_RETURNS_SELECT },
  });
  if (!payment) return false;
  if (
    paymentReturnsSession(
      payment,
      new Set(carriers.map((o) => o.id)),
      args.exceptKey,
      args.drivesMarker,
    )
  ) {
    return true;
  }
  // The end left out a session whose own refund was owed, so that marker's drive still runs.
  if (args.drivesMarker) return false;
  const returnedByEnd = await readReturnedByEarlyEnd(
    db,
    args.appointmentId,
    [payment],
    carriers,
  );
  return returnedByEnd(payment.id, args.ordinal);
}

/**
 * Whether the payment's owed marker or live refunds return a session that any of `carried` ran or missed; pure.
 * `exceptKey` leaves out the refund and the marker under that key itself; for that marker's own drive, also what
 * hand refunds settled of it, which its stored amount is already net of. Any other door counts them.
 */
export function paymentReturnsSession(
  payment: SessionReturns,
  carried: ReadonlySet<string>,
  exceptKey?: string,
  drivesMarker = false,
): boolean {
  const base = (key: string) => key.split(":restored:")[0];
  const own = (key: string | null) =>
    !!exceptKey && !!key && base(key) === base(exceptKey);
  const names = (key: string) => {
    const occurrenceId = sessionKeyOccurrence(key, payment.id);
    return occurrenceId !== null && carried.has(occurrenceId);
  };
  if (
    payment.refundOwedKey &&
    !own(payment.refundOwedKey) &&
    names(payment.refundOwedKey)
  ) {
    return true;
  }
  const markerHeld = drivesMarker && own(payment.refundOwedKey);
  const paidFor = (key: string) => names(key) && !(markerHeld && own(key));
  return payment.refunds.some(
    (r) => !own(r.dedupeKey) && refundSettlesPaise(r, payment.id, paidFor) > 0,
  );
}

/** The learner's answer at the room of a class session their payment got back or is owed. */
export const SESSION_REFUNDED_ROOM_MESSAGE =
  "This session was refunded to you, so its room is closed for you. Your other sessions are not affected.";

/**
 * Whether a learner's class seat got a session number back in full, or is owed it, by {@link paymentReturnsSession},
 * for these seat holders of one class: its room is closed to that seat, whichever occurrence carries the number.
 */
export async function readSessionsReturnedToSeats(
  db: PrismaLike,
  appointmentId: string,
  userIds: readonly string[],
): Promise<(userId: string, ordinal: number) => boolean> {
  const seats = await db.appointmentParticipant.findMany({
    where: { appointmentId, role: "LEARNER", userId: { in: [...userIds] } },
    select: { userId: true, paymentId: true },
  });
  const payments = await db.payment.findMany({
    where: {
      paymentStatus: "SUCCEEDED",
      deletedAt: null,
      OR: [
        { id: { in: seats.flatMap((s) => s.paymentId ?? []) } },
        {
          appointmentId,
          userId: {
            in: seats.filter((s) => !s.paymentId).map((s) => s.userId),
          },
        },
      ],
    },
    select: { id: true, userId: true, ...SESSION_RETURNS_SELECT },
  });
  const returning = payments.filter(
    (p) => p.refundOwedKey || p.refunds.length > 0,
  );
  if (returning.length === 0) return () => false;
  const carriers = await readCarriers(db, appointmentId);
  const returnedByEnd = await readReturnedByEarlyEnd(
    db,
    appointmentId,
    returning,
    carriers,
  );
  return (userId, ordinal) => {
    const carried = new Set(
      carriers.filter((c) => c.ordinal === ordinal).map((c) => c.id),
    );
    const seat = seats.find((s) => s.userId === userId);
    return returning.some(
      (p) =>
        (seat?.paymentId ? p.id === seat.paymentId : p.userId === userId) &&
        (paymentReturnsSession(p, carried) || returnedByEnd(p.id, ordinal)),
    );
  };
}

const FAILED_ITEM = z.object({ unitPaise: z.number().int().positive() });

/** The largest refund under `key` on this payment that failed at the bank after its door was answered, as its person item records it; else null. */
export async function failedSessionRefundPaise(
  db: PrismaLike,
  args: { paymentId: string; key: string },
): Promise<number | null> {
  const items = await db.systemEvent.findMany({
    where: {
      correlationId: { startsWith: SESSION_REFUND_FAILED_PREFIX },
      AND: [
        { context: { path: ["paymentId"], equals: args.paymentId } },
        { context: { path: ["dedupeKey"], equals: keyBase(args.key) } },
      ],
    },
    select: { context: true },
  });
  const paise = items.flatMap((i) => {
    const item = FAILED_ITEM.safeParse(i.context);
    return item.success ? [item.data.unitPaise] : [];
  });
  return paise.length > 0 ? Math.max(...paise) : null;
}

/**
 * A seat that left settled every session it still held, so a session's own key is not sent on it afterwards; only
 * the drive of the owed marker under that key, which the leave counted, still runs, and a person's retry of a
 * refund under it that failed at the bank after the leave counted it, up to that refund's amount.
 */
async function seatLeftBeforeSessionKey(
  db: PrismaLike,
  args: {
    appointmentId: string;
    paymentId: string;
    key: string;
    amountPaise?: number;
  },
): Promise<boolean> {
  const payment = await db.payment.findUnique({
    where: { id: args.paymentId },
    select: { userId: true, refundOwedKey: true },
  });
  if (!payment) return false;
  const live = await db.appointmentParticipant.findFirst({
    where: {
      appointmentId: args.appointmentId,
      status: { in: LIVE_PARTICIPANT_STATUSES },
      OR: [
        { paymentId: args.paymentId },
        { paymentId: null, userId: payment.userId },
      ],
    },
    select: { id: true },
  });
  if (live) return false;
  if (
    payment.refundOwedKey &&
    keyBase(payment.refundOwedKey) === keyBase(args.key)
  ) {
    return false;
  }
  if (args.amountPaise === undefined) return true;
  const failed = await failedSessionRefundPaise(db, args);
  return failed === null || args.amountPaise > failed;
}

/** The refusal a door gets for a class session its payment already got back or owes under another key. */
export const SESSION_ALREADY_REFUNDED_MESSAGE =
  "This session can no longer be refunded.";

/**
 * Whether a refund or owed marker under `key` would return a class session this payment already got back, or owes,
 * under another key, or that its seat settled when it left, or would pass what hand refunds left owed of it. Asked inside the transaction that reserves or stamps it,
 * so racing doors cannot both pass.
 */
export async function sessionKeyAlreadyReturned(
  db: PrismaLike,
  args: {
    paymentId: string;
    key: string;
    amountPaise?: number;
    /** What an owed marker under `key` would stamp. */
    stampPaise?: number;
    drivesMarker?: boolean;
  },
): Promise<boolean> {
  const occurrenceId = sessionKeyOccurrence(args.key, args.paymentId);
  if (!occurrenceId) return false;
  const occurrence = await db.appointmentOccurrence.findUnique({
    where: { id: occurrenceId },
    select: {
      appointmentId: true,
      ordinal: true,
      appointment: { select: { classId: true } },
    },
  });
  if (!occurrence?.appointment.classId) return false;
  if (
    ownSessionOf(args.key) &&
    (await seatLeftBeforeSessionKey(db, {
      ...args,
      appointmentId: occurrence.appointmentId,
    }))
  ) {
    return true;
  }
  const carriers = await readCarriers(db, occurrence.appointmentId);
  const row = await db.payment.findUnique({
    where: { id: args.paymentId },
    select: {
      id: true,
      userId: true,
      amountPaise: true,
      paymentIntent: true,
      ...SESSION_RETURNS_SELECT,
    },
  });
  const payment = await oneAtSessionPrice(db, row);
  if (!payment) return false;
  const { appointmentId, ordinal } = occurrence;
  const carried = new Set(
    carriers.filter((c) => c.ordinal === ordinal).map((c) => c.id),
  );
  if (paymentReturnsSession(payment, carried, args.key, args.drivesMarker)) {
    return true;
  }
  if (!args.drivesMarker) {
    const returnedByEnd = await readReturnedByEarlyEnd(
      db,
      appointmentId,
      [payment],
      carriers,
    );
    if (returnedByEnd(payment.id, ordinal)) return true;
  }
  const askedPaise = args.amountPaise ?? args.stampPaise;
  // Only a session a hand refund paid a part of has a limit here; a marker's drive sends what its stamp was allowed.
  if (
    askedPaise === undefined ||
    args.drivesMarker ||
    !paidSessionPart(payment, carried)
  ) {
    return false;
  }
  const sessionsSold = await sessionsSoldFor(db, appointmentId, payment);
  return (
    askedPaise >
    sessionOutstandingPaise({
      payment,
      sessionsSold,
      ordinal,
      carriers,
      exceptKey: args.key,
    })
  );
}
