/**
 * #1569 — when an earning may be released.
 *
 * The hold used to start at capture time, so a booking paid a month ahead was
 * payable weeks before the call happened and a refund after the session had
 * nothing left to claw back. The anchor is now the later of the capture and the
 * END of the last live occurrence, plus the type's hold hours; a reschedule that
 * moves the call moves the release with it.
 *
 * Its own module: `replaceOccurrence` and the allocator need it, and
 * `earnings-service` pulls Stream, Razorpay and Novu through its imports.
 */

import { EarningStatus, type Prisma } from "@prisma/client";

import type { PrismaLike, Tx } from "@/lib/prisma";
import { sumPaise } from "@/lib/payments/utils/money";
import { PAYOUT_CONSTANTS, type AppointmentType } from "./constants";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

// #1569 — a voided session never anchors a hold: it was not delivered.
const DEAD_OCCURRENCE_STATUSES = [
  "CANCELLED",
  "RESCHEDULED",
  "VOIDED",
] as const;

/** Hours the type's earnings are held after the anchor. */
export function holdHoursFor(appointmentType: AppointmentType): number {
  return (
    PAYOUT_CONSTANTS.HOLD_PERIOD_HOURS[appointmentType] ||
    PAYOUT_CONSTANTS.HOLD_PERIOD_HOURS.CONSULTATION
  );
}

/** `max(captureTime, lastOccurrenceEndsAt) + holdHours`. */
export function computeHoldUntil(args: {
  capturedAt: Date;
  lastOccurrenceEndsAt: Date | null;
  holdHours: number;
}): Date {
  const anchor = Math.max(
    args.capturedAt.getTime(),
    args.lastOccurrenceEndsAt?.getTime() ?? 0,
  );
  return new Date(anchor + args.holdHours * HOUR_MS);
}

type NewExpertDb = {
  expertEarnings: Pick<Tx["expertEarnings"], "findFirst" | "aggregate">;
};

/**
 * `holdUntilAt` plus the new-expert days when the expert's first paid earning is
 * under the tenure window old (or they have none yet) or their lifetime share,
 * net of refunds, is below the threshold. A null hold stays null.
 */
export async function withNewExpertHold(
  db: NewExpertDb,
  consultantProfileId: string | null,
  holdUntilAt: Date | null,
  now = new Date(),
): Promise<Date | null> {
  if (!holdUntilAt || !consultantProfileId) return holdUntilAt;
  const first = await db.expertEarnings.findFirst({
    where: {
      expertProfileId: consultantProfileId,
      payment: { paymentStatus: "SUCCEEDED" },
    },
    orderBy: { createdAt: "asc" },
    select: { createdAt: true },
  });
  let isNew =
    !first ||
    now.getTime() - first.createdAt.getTime() <
      PAYOUT_CONSTANTS.NEW_EXPERT_TENURE_DAYS * DAY_MS;
  if (!isNew) {
    const lifetime = await db.expertEarnings.aggregate({
      where: {
        expertProfileId: consultantProfileId,
        status: { not: EarningStatus.REFUNDED },
      },
      _sum: { expertSharePaise: true, refundedShareAmount: true },
    });
    isNew =
      sumPaise(lifetime._sum.expertSharePaise) -
        sumPaise(lifetime._sum.refundedShareAmount) <
      PAYOUT_CONSTANTS.NEW_EXPERT_LIFETIME_SHARE_PAISE;
  }
  return isNew
    ? new Date(
        holdUntilAt.getTime() +
          PAYOUT_CONSTANTS.NEW_EXPERT_EXTRA_HOLD_DAYS * DAY_MS,
      )
    : holdUntilAt;
}

/**
 * Stamps `holdUntilAt` on the deferred consultant earnings `where` selects,
 * adding the new-expert days per payee; answers the rows stamped.
 */
export async function stampConsultantHolds(
  db: {
    expertEarnings: Pick<
      Tx["expertEarnings"],
      "findMany" | "findFirst" | "aggregate" | "updateMany"
    >;
  },
  where: Prisma.ExpertEarningsWhereInput,
  holdUntilAt: Date,
): Promise<number> {
  const payees = await db.expertEarnings.findMany({
    where,
    select: { expertProfileId: true },
    distinct: ["expertProfileId"],
  });
  let stamped = 0;
  for (const { expertProfileId: consultantProfileId } of payees) {
    const res = await db.expertEarnings.updateMany({
      where: { ...where, expertProfileId: consultantProfileId },
      data: {
        holdUntilAt: await withNewExpertHold(
          db,
          consultantProfileId,
          holdUntilAt,
        ),
      },
    });
    stamped += res.count;
  }
  return stamped;
}

/** The end of the appointment's last live occurrence, or null when it has none. */
export async function lastLiveOccurrenceEnd(
  db: PrismaLike,
  appointmentId: string,
): Promise<Date | null> {
  const last = await db.appointmentOccurrence.findFirst({
    where: {
      appointmentId,
      deletedAt: null,
      completionStatus: { notIn: [...DEAD_OCCURRENCE_STATUSES] },
    },
    orderBy: { endsAt: "desc" },
    select: { endsAt: true },
  });
  return last?.endsAt ?? null;
}

/** Unreleased rows a session move re-anchors: a hold on a PENDING row freezes its status, not its date. */
const UNRELEASED = {
  OR: [
    { status: "PENDING" as const },
    { status: "HELD" as const, preHoldStatus: "PENDING" as const },
  ],
};

/**
 * Pull a reschedule's hold push back once its proposal ends, restored (withdraw,
 * expiry, decline) or confirmed (auto-confirm, accept): every unreleased hold later
 * than what the live sessions imply (plus the new-expert days) returns to it.
 * Never earlier than that; a NULL hold (an undelivered tranche) and a settled
 * subscription cycle's tranche are left alone.
 */
export async function restoreEarningsHold(
  db: PrismaLike,
  appointmentId: string,
): Promise<number> {
  const appointment = await db.appointment.findUnique({
    where: { id: appointmentId },
    select: {
      appointmentType: true,
      payments: {
        where: { paymentStatus: "SUCCEEDED", deletedAt: null },
        select: { id: true },
      },
    },
  });
  if (!appointment || appointment.payments.length === 0) return 0;
  const lastEnd = await lastLiveOccurrenceEnd(db, appointmentId);
  const holdHours = holdHoursFor(
    appointment.appointmentType as AppointmentType,
  );
  // A settled subscription cycle keeps its own hold (cycle settle + hold).
  const where = {
    paymentId: { in: appointment.payments.map((p) => p.id) },
    ...UNRELEASED,
    holdUntilAt: { not: null },
    cycleOrdinal: null,
  };
  const select = {
    id: true,
    createdAt: true,
    holdUntilAt: true,
    expertProfileId: true,
  } as const;
  const [consultantRows, orgRows] = await Promise.all([
    db.expertEarnings.findMany({ where, select }),
    db.organizationEarnings.findMany({
      where,
      select: { id: true, createdAt: true, holdUntilAt: true },
    }),
  ]);
  const implied = (createdAt: Date) =>
    computeHoldUntil({
      capturedAt: createdAt,
      lastOccurrenceEndsAt: lastEnd,
      holdHours,
    });
  let moved = 0;
  for (const row of consultantRows) {
    const target = await withNewExpertHold(
      db,
      row.expertProfileId,
      implied(row.createdAt),
    );
    if (!row.holdUntilAt || !target || row.holdUntilAt <= target) continue;
    const res = await db.expertEarnings.updateMany({
      where: { id: row.id, ...UNRELEASED, holdUntilAt: row.holdUntilAt },
      data: { holdUntilAt: target },
    });
    moved += res.count;
  }
  for (const row of orgRows) {
    const target = implied(row.createdAt);
    if (!row.holdUntilAt || row.holdUntilAt <= target) continue;
    const res = await db.organizationEarnings.updateMany({
      where: { id: row.id, ...UNRELEASED, holdUntilAt: row.holdUntilAt },
      data: { holdUntilAt: target },
    });
    moved += res.count;
  }
  return moved;
}

/** Types whose fee buys ONE call; a subscription or class fee buys the purchase. */
const PER_CALL_TYPES: readonly AppointmentType[] = ["CONSULTATION", "WEBINAR"];

/**
 * What a capture stamps on its earnings: the paid occurrence for a per-call
 * fee (NULL for a whole-purchase fee, until it is split) and the end the hold
 * anchors on.
 */
export async function resolveEarningsAnchor(
  db: PrismaLike,
  appointmentId: string | null | undefined,
  appointmentType: AppointmentType,
): Promise<{
  appointmentOccurrenceId: string | null;
  lastOccurrenceEndsAt: Date | null;
}> {
  if (!appointmentId) {
    return { appointmentOccurrenceId: null, lastOccurrenceEndsAt: null };
  }
  const last = await db.appointmentOccurrence.findFirst({
    where: {
      appointmentId,
      deletedAt: null,
      completionStatus: { notIn: [...DEAD_OCCURRENCE_STATUSES] },
    },
    orderBy: { endsAt: "desc" },
    select: { id: true, endsAt: true },
  });
  return {
    appointmentOccurrenceId:
      last && PER_CALL_TYPES.includes(appointmentType) ? last.id : null,
    lastOccurrenceEndsAt: last?.endsAt ?? null,
  };
}

/**
 * Re-anchor every unreleased earning of the appointment's payments after its
 * live occurrences changed (first allocation, top-up, reschedule). PENDING rows
 * and rows held from PENDING, which stay HELD; a READY or PAID row has already
 * left the hold, and a subscription tranche keeps the date its cycle stamped.
 * A consultant row's date carries the payee's new-expert days; an
 * organisation row's never does.
 *
 * The capture instant is the earnings row's own `createdAt` — Payment carries
 * no capture timestamp and its `createdAt` is order creation, which can sit
 * days earlier — and a hold is never moved EARLIER than it already is: a
 * recompute may only extend the wait, never shorten a release the capture
 * already promised.
 */
export async function recomputeEarningsHold(
  db: PrismaLike,
  appointmentId: string,
): Promise<number> {
  const appointment = await db.appointment.findUnique({
    where: { id: appointmentId },
    select: {
      appointmentType: true,
      payments: {
        where: { paymentStatus: "SUCCEEDED", deletedAt: null },
        select: { id: true },
      },
    },
  });
  if (!appointment || appointment.payments.length === 0) return 0;

  const lastEnd = await lastLiveOccurrenceEnd(db, appointmentId);
  const holdHours = holdHoursFor(
    appointment.appointmentType as AppointmentType,
  );
  // A subscription tranche keeps its own date: only the completion path stamps
  // it, and once stamped a later session never moves it.
  const wherePendingHold = {
    paymentId: { in: appointment.payments.map((p) => p.id) },
    ...UNRELEASED,
    holdUntilAt: { not: null },
    cycleOrdinal: null,
  };
  const [pendingConsultant, pendingOrg] = await Promise.all([
    db.expertEarnings.findMany({
      where: wherePendingHold,
      select: {
        id: true,
        createdAt: true,
        holdUntilAt: true,
        expertProfileId: true,
      },
    }),
    db.organizationEarnings?.findMany({
      where: wherePendingHold,
      select: { id: true, createdAt: true, holdUntilAt: true },
    }) ?? Promise.resolve([]),
  ]);
  let moved = 0;
  for (const earning of pendingConsultant) {
    if (!earning.holdUntilAt) continue;
    // The new-expert days follow the payee, as at mint.
    const computed = await withNewExpertHold(
      db,
      earning.expertProfileId,
      computeHoldUntil({
        capturedAt: earning.createdAt,
        lastOccurrenceEndsAt: lastEnd,
        holdHours,
      }),
    );
    if (!computed || computed.getTime() <= earning.holdUntilAt.getTime()) {
      continue;
    }
    const res = await db.expertEarnings.updateMany({
      where: {
        id: earning.id,
        ...UNRELEASED,
        holdUntilAt: { lt: computed },
      },
      data: { holdUntilAt: computed },
    });
    moved += res.count;
  }
  for (const earning of pendingOrg) {
    if (!earning.holdUntilAt) continue;
    const computed = computeHoldUntil({
      capturedAt: earning.createdAt,
      lastOccurrenceEndsAt: lastEnd,
      holdHours,
    });
    if (computed.getTime() <= earning.holdUntilAt.getTime()) continue;
    const res = await db.organizationEarnings.updateMany({
      where: {
        id: earning.id,
        ...UNRELEASED,
        holdUntilAt: { lt: computed },
      },
      data: { holdUntilAt: computed },
    });
    moved += res.count;
  }
  return moved;
}
