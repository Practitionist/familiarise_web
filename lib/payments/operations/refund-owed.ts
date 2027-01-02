import { MEMBER_PAID_SINCE_CLEARED } from "./cleared-member-cash";
import {
  CREDIT_BACK_PREFIX,
  isGoodwillOwedKey,
} from "@/lib/payments/billing/member-paid-record";
import { transitionOverage } from "@/lib/payments/billing/overage-transitions";
import { oneAtSessionPrice } from "@/lib/payments/billing/paid-by-member";
import {
  PaymentStatus,
  Prisma,
  type RefundPurpose,
  RefundStatus,
} from "@prisma/client";

import prisma, { type Tx } from "@/lib/prisma";
import {
  recordSystemError,
  recordSystemErrorSafe,
  recordSystemEvent,
} from "@/lib/enterprise/system-events";
import { Refusal } from "@/lib/errors/refusal";
import { LAUNCH_TIMEZONE } from "@/lib/scheduling/weeklyUtcOffset";
import { formatDateLabel } from "@/lib/time/display";
import { DISPUTE_INACTIVE_FOR_GATING } from "@/lib/payments/dispute-status";
import type { FundingRail } from "@/lib/payments/funding-rail";
import { GATEWAY_NOT_FOUND, REFUND_TOO_OLD } from "@/lib/payments/core/types";
import {
  AWAITING_FIGURE_DISPUTE_WHERE,
  REFUNDABLE_BALANCE_SELECT,
  owedBalancePaise,
  refundableBalancePaise,
} from "@/lib/payments/refundable-balance";
import { holdForPersonsAnswer } from "@/lib/payments/payouts/payment-hold";
import { namesKnownObligation, paysOnlyItsKey } from "./refund-purpose";
import { OWED_ALREADY_HELD_PREFIX } from "./top-up-record";
import {
  cancelOpenPayoutsForPayment,
  cancelOpenPayoutsForPayments,
} from "@/lib/payments/payouts/cancel-open-payouts";
import { stampTranchesOnCancel } from "@/lib/booking/mentorship-cycle";
import { INCIDENT_REFUND_KEY_PREFIX } from "@/lib/booking/incident-keys";
import {
  CLASS_END_REFUND_KEY_PREFIX,
  isSessionRefundKey,
} from "@/lib/booking/class-series";
import {
  namesSameObligation,
  SESSION_ALREADY_REFUNDED_MESSAGE,
  sessionKeyAlreadyReturned,
  sessionKeyOccurrence,
  sessionNamedBy,
} from "@/lib/booking/session-number-refunds";
import { refundNamesSession } from "@/lib/booking/plan-no-show-rules";
import { withSerializableRetry } from "@/lib/db/serializable-retry";
import {
  refundMetadataSchema,
  type HandSettledOwed,
} from "@/schemas/refund-metadata";
import {
  CLEARED_MARKER,
  bumpOwedAttempt,
  countOwedDriveFailure,
  debtKeysOf,
  owedKeyBase,
  reportFailedSessionRefund,
  FAILED_HAND_REFUND,
  MAX_REFUND_OWED_ATTEMPTS,
  nextAttempt,
  restoreOwedOnFailedRefund,
  rupees,
} from "./owed-refund-failure";
import { BANK_REFUND_PREFIX } from "@/lib/payments/refund-window";
import { refundBookingPayment } from "./booking-refund";
import {
  findDedupedRefund,
  RefundGatewayError,
  RefundValidationError,
} from "./refund";

/**
 * A refund a door owes on one payment, stamped in the same commit that ended
 * the booking (state-as-outbox: the marker is the work queue). `amountPaise`
 * null means the full remaining balance, the only shape the credits rail takes.
 */
export type RefundOwedMarker = {
  paymentId: string;
  amountPaise: number | null;
  key: string;
  reason: string;
  /** Failed drives so far; the sweep retires the marker at the cap. */
  attempts?: number;
};

/** The standing ops finding for a payment whose stuck marker blocks a cancel. */
export const REFUND_NEEDS_SUPPORT_PREFIX = "refund-needs-support:";

/**
 * A refund that settles the debt its marker names (`debtKeysOf`) clears the marker in the settling transaction, by CAS
 * on that key, so the payment's earnings hold lifts.
 */
export async function clearOwedMarkerSettledBy(
  tx: Pick<Tx, "payment">,
  paymentId: string,
  keys: readonly string[],
): Promise<void> {
  if (keys.length === 0) return;
  await tx.payment.updateMany({
    where: { id: paymentId, refundOwedKey: { in: [...keys] } },
    data: CLEARED_MARKER,
  });
}

/** What an operator needs to see of the owed refund that already went out. */
const SENT_REFUND_SELECT = {
  id: true,
  status: true,
  amountPaise: true,
  createdAt: true,
  refundId: true,
} as const;

type SentRefund = {
  id: string;
  amountPaise: bigint | number;
  createdAt: Date;
  refundId: string | null;
};

/**
 * The refusal a hand refund gets when the payment's owed refund already went
 * out, with the amount, date and reference of that refund.
 */
function owedAlreadySent(
  paymentId: string,
  key: string,
  sent: SentRefund,
): RefundValidationError {
  const reference = sent.refundId ?? sent.id;
  const on = formatDateLabel(sent.createdAt, { zone: LAUNCH_TIMEZONE });
  return new RefundValidationError(
    `${rupees(Number(sent.amountPaise))} already went back to the buyer on ${on} (refund ${reference}), so nothing is owed on this payment. Only submit again if you mean to refund more on top of this.`,
    "OWED_REFUND_ALREADY_SENT",
    { paymentId, key, refundRowId: sent.id, reference },
  );
}

/**
 * Before an operator's refund opens its transaction, given the marker key it
 * read: when that owed refund already succeeded, clears the marker and refuses,
 * so the hand refund never pays the same money twice.
 */
export async function refuseIfOwedAlreadySent(
  paymentId: string,
  key: string | null | undefined,
): Promise<void> {
  if (!key) return;
  const own = await prisma.refund.findUnique({
    where: { dedupeKey: key },
    select: SENT_REFUND_SELECT,
  });
  if (own?.status !== RefundStatus.SUCCEEDED) return;
  await clearOwedMarkerSettledBy(prisma, paymentId, [key]);
  throw owedAlreadySent(paymentId, key, own);
}

/** Refuses when a door owed and sent its refund after this one read the payment: nothing is left to pay towards. */
async function refuseIfOwedSentMeanwhile(
  tx: Pick<Tx, "refund">,
  paymentId: string,
  sentBefore: readonly string[],
): Promise<void> {
  const sent = await tx.refund.findMany({
    where: {
      paymentId,
      status: { in: [RefundStatus.SUCCEEDED, RefundStatus.PENDING] },
      dedupeKey: { not: null, notIn: [...sentBefore] },
      // Another person's support refund is no debt of the payment's.
      supportRecommendation: { is: null },
    },
    select: { dedupeKey: true, ...SENT_REFUND_SELECT },
  });
  const owed = sent.find((r) => namesKnownObligation(r.dedupeKey));
  if (owed?.dedupeKey) throw owedAlreadySent(paymentId, owed.dedupeKey, owed);
}

/** How much of the owed refund a hand refund covers. */
export type HandRefundCover =
  /** Restores everything left (the credits rail's whole restoration). */
  | { kind: "whole" }
  /** Moves `handPaise` out of a balance of `refundableBeforePaise`. */
  | { kind: "amount"; handPaise: number; refundableBeforePaise: number }
  /** A partial credit return, which a full-balance credit marker cannot shrink to. */
  | { kind: "credits-part" };

/**
 * An operator's refund settles the payment's owed refund by hand, inside the
 * refund's own transaction and by CAS on the marker key and its owed amount:
 * one that covers what is owed clears the marker, a smaller one reduces it and
 * leaves its attempts and backoff alone. Refused while the marker's own refund
 * is in flight, and once it has already gone out, also when a door owed and sent
 * it after this refund read the payment (`sentBefore`: the keys sent by then).
 */
export async function settleOwedByHand(
  tx: Pick<Tx, "payment" | "refund">,
  paymentId: string,
  cover: HandRefundCover,
  sentBefore?: readonly string[],
): Promise<HandSettledOwed | null> {
  const row = await tx.payment.findUnique({
    where: { id: paymentId },
    select: {
      refundOwedKey: true,
      refundOwedPaise: true,
      refundOwedReason: true,
      refundOwedAttempts: true,
    },
  });
  const key = row?.refundOwedKey;
  if (!key) {
    if (sentBefore) await refuseIfOwedSentMeanwhile(tx, paymentId, sentBefore);
    return null;
  }
  const own = await tx.refund.findUnique({
    where: { dedupeKey: key },
    select: SENT_REFUND_SELECT,
  });
  if (own?.status === RefundStatus.PENDING) {
    throw new RefundValidationError(
      "This payment's owed refund is being sent right now. Wait for it to finish, then check what is still owed before refunding by hand.",
      "OWED_REFUND_IN_FLIGHT",
      { paymentId, key },
    );
  }
  const stamped =
    row.refundOwedPaise === null ? null : Number(row.refundOwedPaise);
  const where = { id: paymentId, refundOwedKey: key, refundOwedPaise: stamped };
  // The pre-check clears it; one that succeeded since is still never paid twice.
  if (own?.status === RefundStatus.SUCCEEDED)
    throw owedAlreadySent(paymentId, key, own);
  if (cover.kind === "credits-part") {
    throw new RefundValidationError(
      "This payment still owes its whole credit restoration. Return every remaining session, or let the owed restoration run.",
      "OWED_RESTORATION_WHOLE",
      { paymentId, key },
    );
  }
  // A hand refund of nothing settles nothing; never let a non-positive amount grow the debt.
  if (cover.kind === "amount" && cover.handPaise <= 0) return null;
  const reason = row.refundOwedReason ?? "refund owed";
  const owedNow =
    stamped ?? (cover.kind === "amount" ? cover.refundableBeforePaise : null);
  if (
    cover.kind === "whole" ||
    owedNow === null ||
    cover.handPaise >= owedNow
  ) {
    const { count } = await tx.payment.updateMany({
      where,
      data: CLEARED_MARKER,
    });
    if (count === 0) return null;
    return {
      key,
      reason,
      owedPaise: stamped,
      settledPaise: owedNow ?? 0,
      stillOwedPaise: 0,
      note:
        owedNow === null
          ? "The owed refund is fully settled."
          : `The owed ${rupees(owedNow)} is fully settled.`,
    };
  }
  const stillOwedPaise = owedNow - cover.handPaise;
  const { count } = await tx.payment.updateMany({
    where,
    data: { refundOwedPaise: stillOwedPaise },
  });
  if (count === 0) return null;
  return {
    key,
    reason,
    owedPaise: stamped,
    settledPaise: cover.handPaise,
    stillOwedPaise,
    note:
      row.refundOwedAttempts >= MAX_REFUND_OWED_ATTEMPTS
        ? `Settled ${rupees(cover.handPaise)} of the owed ${rupees(owedNow)}; ${rupees(stillOwedPaise)} still owed, and its automatic retries are spent: refund it by hand.`
        : `Settled ${rupees(cover.handPaise)} of the owed ${rupees(owedNow)}; ${rupees(stillOwedPaise)} still owed and retrying.`,
  };
}

/**
 * A drive refunds only while its marker still holds the payment at the amount
 * it read: a hand refund that cleared it settles the drive, one that reduced it
 * leaves the marker for the next drive to read afresh.
 */
async function assertOwedMarkerHeld(
  tx: Pick<Tx, "payment" | "dispute">,
  paymentId: string,
  owed: { key: string; amountPaise: number | null },
): Promise<void> {
  const row = await tx.payment.findUnique({
    where: { id: paymentId },
    select: { refundOwedKey: true, refundOwedPaise: true },
  });
  if (row?.refundOwedKey !== owed.key) {
    throw new RefundValidationError(
      `Payment ${paymentId} no longer owes ${owed.key}`,
      "OWED_MARKER_SETTLED",
    );
  }
  const now = row.refundOwedPaise === null ? null : Number(row.refundOwedPaise);
  if (now !== owed.amountPaise) {
    throw new RefundValidationError(
      `Payment ${paymentId}'s owed refund ${owed.key} changed since it was read`,
      "OWED_MARKER_CHANGED",
    );
  }
  // Re-read here so a figure-less verdict that commits during the drive still stops it.
  if (await awaitsDisputeFigure(tx, paymentId)) {
    throw new RefundValidationError(
      `Payment ${paymentId}'s owed refund ${owed.key} waits for the amount the bank took on a dispute`,
      OWED_AWAITS_DISPUTE_FIGURE,
    );
  }
}

/** The refusal of a marker drive while a dispute on its payment has no figure. */
const OWED_AWAITS_DISPUTE_FIGURE = "OWED_AWAITS_DISPUTE_FIGURE";

/** How long a drive waiting for a dispute's figure rests; the figure's arrival makes the marker due at once. */
const DISPUTE_FIGURE_RECHECK_MS = 6 * 60 * 60_000;

/** True while a dispute on the payment, settled against the platform, has no figure recorded. */
export async function awaitsDisputeFigure(
  db: Pick<Tx, "dispute">,
  paymentId: string,
): Promise<boolean> {
  const row = await db.dispute.findFirst({
    where: { paymentId, ...AWAITING_FIGURE_DISPUTE_WHERE },
    select: { id: true },
  });
  return row !== null;
}

/**
 * A dispute's figure was just recorded and settled: the refund owed on the
 * payment, rested while it waited, is due for the next drive.
 */
export async function makeOwedRefundDue(
  tx: Pick<Tx, "payment">,
  paymentId: string,
): Promise<void> {
  await tx.payment.updateMany({
    where: { id: paymentId, refundOwedKey: { not: null } },
    data: { refundOwedNextAt: null },
  });
}

/**
 * What a drive that found nothing to refund, or a figure missing, does with
 * its marker, decided in one transaction with the write: the marker as read
 * (key and amount), whether a dispute still lacks its figure, and the balance
 * are re-read there, so a figure that lands meanwhile leaves the netted
 * remainder due instead of being rested or cleared.
 */
async function endEmptyDrive(
  marker: RefundOwedMarker,
  mode: "rest" | "settle",
): Promise<RefundOwedOutcome> {
  const changed: RefundOwedOutcome = { kind: "blocked", by: "marker-changed" };
  try {
    return await withSerializableRetry(() =>
      prisma.$transaction(
        async (tx): Promise<RefundOwedOutcome> => {
          const row = await tx.payment.findUnique({
            where: { id: marker.paymentId },
            select: {
              amountPaise: true,
              refundOwedKey: true,
              refundOwedPaise: true,
              appointment: {
                select: { mentorship: { select: { status: true } } },
              },
              ...REFUNDABLE_BALANCE_SELECT,
            },
          });
          if (row?.refundOwedKey !== marker.key) return { kind: "settled" };
          const owedPaise =
            row.refundOwedPaise === null ? null : Number(row.refundOwedPaise);
          if (owedPaise !== marker.amountPaise) return changed;
          const held = {
            id: marker.paymentId,
            refundOwedKey: marker.key,
            refundOwedPaise: owedPaise,
          };
          if (await awaitsDisputeFigure(tx, marker.paymentId)) {
            await tx.payment.updateMany({
              where: held,
              data: {
                refundOwedNextAt: new Date(
                  Date.now() + DISPUTE_FIGURE_RECHECK_MS,
                ),
              },
            });
            return { kind: "blocked", by: "dispute-figure" };
          }
          if (
            mode === "rest" ||
            refundableBalancePaise(Number(row.amountPaise), row) > 0
          ) {
            return changed;
          }
          const cleared = await tx.payment.updateMany({
            where: held,
            data: CLEARED_MARKER,
          });
          if (cleared.count !== 1) return changed;
          // The bank took back all of a charge we were to return, so no refund is left to close it.
          if (marker.key.startsWith(CREDIT_BACK_PREFIX) && owedPaise === null) {
            await transitionOverage(
              tx,
              {
                paymentId: marker.paymentId,
                overageBehavior: "CHARGE_MEMBER",
              },
              "REVERSED",
              { reversedAt: new Date() },
              { fromIn: ["CHARGED"] },
            );
          }
          // No refund ran, so no cascade dates the tranches a cancelled plan keeps.
          if (row.appointment?.mentorship?.status === "CANCELLED") {
            await stampTranchesOnCancel(tx, {
              paymentId: marker.paymentId,
              now: new Date(),
            });
          }
          return { kind: "settled" };
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
      ),
    );
  } catch {
    // Unread: the marker stays as it is for the next drive.
    return mode === "rest"
      ? { kind: "blocked", by: "dispute-figure" }
      : changed;
  }
}

/** What a refund rail does with the payment's owed-refund marker inside its refund transaction. */
export type OwedMarkerInput = {
  /** The refund's own key; one that names an obligation pays that one alone. */
  dedupeKey?: string;
  /** An operator's refund: it settles the payment's owed refund by hand, unless it is goodwill. */
  settlesOwedByHand?: boolean;
  /** What a person said a money refund on a plan is for; stored on the refund. Goodwill settles nothing owed. */
  purpose?: RefundPurpose;
  /** The keys of the payment's refunds sent before this hand refund opened its transaction. */
  sentBefore?: readonly string[];
  /** The held top-up (its event key) an operator's refund pays after any owed refund it settles first. */
  paysTopUp?: string;
  /** The class session an operator's refund pays a part of (the session's own refund key), leaving the rest owed. */
  paysSession?: string;
  /** A marker drive: it refunds only while this marker still holds the payment as read. */
  owedMarker?: { key: string; amountPaise: number | null };
};

/** Whether a hand refund pays towards what the payment owes: goodwill is on top of it. */
export const settlesOwed = (input: OwedMarkerInput): boolean =>
  input.settlesOwedByHand === true && input.purpose !== "GOODWILL";

/**
 * Whether the marker owes something other than what the refund's own key names, so the refund leaves it owed. A
 * plan's or a consultation's close owes its undelivered sessions together, so a refund of one of them settles that
 * part; a class seat's release counted a session refunded on its own apart.
 */
async function owesAnother(
  tx: Pick<Tx, "payment" | "appointmentOccurrence">,
  paymentId: string,
  dedupeKey: string | undefined,
): Promise<boolean> {
  if (!dedupeKey || !paysOnlyItsKey(dedupeKey)) return false;
  const row = await tx.payment.findUnique({
    where: { id: paymentId },
    select: {
      refundOwedKey: true,
      appointment: { select: { classId: true } },
    },
  });
  const owedKey = row?.refundOwedKey;
  if (!owedKey) return false;
  if (
    !row.appointment?.classId &&
    sessionNamedBy(dedupeKey, paymentId) &&
    !sessionNamedBy(owedKey, paymentId)
  ) {
    return false;
  }
  return !(await namesSameObligation(tx, paymentId, dedupeKey, owedKey));
}

/**
 * The marker side of a refund's own transaction; what a hand refund settled, if anything. A refund whose key names
 * an obligation settles only that one's marker; the credits rail's whole restoration pays every one.
 */
export async function claimOwedMarker(
  tx: Pick<Tx, "payment" | "refund" | "dispute" | "appointmentOccurrence">,
  paymentId: string,
  input: OwedMarkerInput,
  cover: HandRefundCover,
): Promise<HandSettledOwed | null> {
  if (input.owedMarker)
    await assertOwedMarkerHeld(tx, paymentId, input.owedMarker);
  if (
    !settlesOwed(input) ||
    (cover.kind !== "whole" &&
      (await owesAnother(tx, paymentId, input.dedupeKey)))
  ) {
    return null;
  }
  return settleOwedByHand(tx, paymentId, cover, input.sentBefore);
}

/**
 * Moves a refund to FAILED through the caller's CAS and, in the same
 * transaction, gives back the owed refund it settled by hand and counts the
 * failed drive when it was the marker's own refund. `afterAnswer`: its door was
 * already answered PENDING, so a session unit's own refund is left to a person.
 */
export function failRefund(
  refundRowId: string,
  fail: (tx: Tx) => Promise<{ count: number }>,
  opts: { afterAnswer?: boolean } = {},
): Promise<{ count: number }> {
  return prisma.$transaction(async (tx) => {
    const moved = await fail(tx);
    if (moved.count === 1) {
      await restoreOwedOnFailedRefund(tx, refundRowId);
      await countOwedDriveFailure(tx, refundRowId);
      if (opts.afterAnswer) await reportFailedSessionRefund(tx, refundRowId);
    }
    return moved;
  });
}

/** A refund that failed, was then paid by bank and arrives after all has paid the payer twice: a person is told. */
async function reportPaidByBankToo(
  tx: Tx,
  refund: { id: string; paymentId: string; dedupeKey: string | null },
): Promise<void> {
  const byBank = await tx.refund.findMany({
    where: {
      paymentId: refund.paymentId,
      refundId: { startsWith: BANK_REFUND_PREFIX },
    },
    select: { id: true, amountPaise: true, metadata: true },
  });
  const keys = debtKeysOf(refund);
  const paid = byBank.find((r) => {
    const settled = refundMetadataSchema.safeParse(r.metadata).data?.settledOwed
      ?.key;
    return settled !== undefined && keys.includes(owedKeyBase(settled));
  });
  if (!paid) return;
  await recordSystemError({
    organizationId: null,
    category: "PAYMENT",
    summary: `Refund ${refund.id} on payment ${refund.paymentId} arrived after all, and ${rupees(Number(paid.amountPaise))} of it was already paid by bank — the payer may have it twice`,
    err: new Error("PAID_BY_BANK_AND_BY_GATEWAY"),
    context: { refundRowId: refund.id, bankRefundRowId: paid.id },
    db: tx,
  });
}

/**
 * A failed hand refund that later succeeds moved the money after all, so the
 * owed refund it gave back is taken off the marker again by CAS, once.
 */
export async function resettleOwedOnLateSuccess(
  tx: Tx,
  refundRowId: string,
): Promise<void> {
  const refund = await tx.refund.findUnique({
    where: { id: refundRowId },
    select: {
      id: true,
      paymentId: true,
      dedupeKey: true,
      metadata: true,
      updatedAt: true,
    },
  });
  if (refund) await reportPaidByBankToo(tx, refund);
  const meta = FAILED_HAND_REFUND.safeParse(refund?.metadata);
  if (!refund || !meta.success) return;
  const { settledOwedRestoredPaise: given, settledOwedRestoredKey: key } =
    meta.data;
  if (!meta.data.settledOwedRestored || meta.data.settledOwedResettled) return;
  const claimed = await tx.refund.updateMany({
    where: { id: refundRowId, updatedAt: refund.updatedAt },
    data: {
      metadata: {
        ...meta.data,
        settledOwedResettled: true,
      } as Prisma.InputJsonValue,
    },
  });
  if (claimed.count === 0 || !given || !key) return;
  const payment = await tx.payment.findUnique({
    where: { id: refund.paymentId },
    select: { refundOwedKey: true, refundOwedPaise: true },
  });
  const owedNow =
    payment?.refundOwedPaise === null || payment?.refundOwedPaise === undefined
      ? null
      : Number(payment.refundOwedPaise);
  if (payment?.refundOwedKey !== key || owedNow === null) {
    await recordSystemError({
      organizationId: null,
      category: "PAYMENT",
      summary: `Hand refund ${refundRowId} on payment ${refund.paymentId} succeeded after its ${rupees(given)} owed refund was given back, and that marker has moved on — check for a double refund`,
      err: new Error("OWED_REFUND_LATE_SUCCESS"),
      context: { refundRowId, key, given, heldKey: payment?.refundOwedKey },
      db: tx,
    });
    return;
  }
  const where = {
    id: refund.paymentId,
    refundOwedKey: key,
    refundOwedPaise: owedNow,
  };
  await tx.payment.updateMany(
    owedNow <= given
      ? { where, data: CLEARED_MARKER }
      : { where, data: { refundOwedPaise: owedNow - given } },
  );
}

export const REFUND_OWED_SELECT = {
  id: true,
  refundOwedKey: true,
  refundOwedPaise: true,
  refundOwedReason: true,
  refundOwedAttempts: true,
} as const;

/** The marker on a row read with {@link REFUND_OWED_SELECT}, or null when none is set. */
export function markerFromRow(row: {
  id: string;
  refundOwedKey: string | null;
  refundOwedPaise: number | null;
  refundOwedReason: string | null;
  refundOwedAttempts: number;
}): RefundOwedMarker | null {
  if (!row.refundOwedKey) return null;
  return {
    paymentId: row.id,
    amountPaise: row.refundOwedPaise,
    key: row.refundOwedKey,
    reason: row.refundOwedReason ?? "refund owed",
    attempts: row.refundOwedAttempts,
  };
}

const STAMPABLE = {
  paymentStatus: PaymentStatus.SUCCEEDED,
  deletedAt: null,
  refundOwedKey: null,
} as const;

export const REFUND_NEEDS_SUPPORT = "REFUND_NEEDS_SUPPORT";
export const REFUND_IN_PROGRESS = "REFUND_IN_PROGRESS";

/** What the refused door was changing: a whole booking, one seat in it, a whole class or webinar, or one session's outcome. */
export type HeldMarkerSubject =
  "booking" | "seat" | "class" | "webinar" | "session";

const HELD_MARKER_COPY: Record<
  HeldMarkerSubject,
  { needsSupport: string; inProgress: string }
> = {
  booking: {
    needsSupport:
      "A refund on this booking needs our support team before it can be cancelled. We've been notified and will be in touch.",
    inProgress:
      "A refund on this booking is still being processed. You can make changes once it completes.",
  },
  seat: {
    needsSupport:
      "This seat couldn't be released yet: a refund on it needs our support team. We've been notified and will be in touch.",
    inProgress:
      "This seat couldn't be released yet: a refund on it is still being processed. You can release it once that completes.",
  },
  class: {
    needsSupport:
      "This class couldn't be cancelled yet: a refund on one of its seats needs our support team. We've been notified and will be in touch.",
    inProgress:
      "This class couldn't be cancelled yet: a refund on one of its seats is still being processed. Try again once it completes.",
  },
  webinar: {
    needsSupport:
      "This webinar couldn't be cancelled yet: a refund on one of its seats needs our support team. We've been notified and will be in touch.",
    inProgress:
      "This webinar couldn't be cancelled yet: a refund on one of its seats is still being processed. Try again once it completes.",
  },
  session: {
    needsSupport:
      "The outcome was not changed: another refund on this booking needs a person first.",
    inProgress:
      "The outcome was not changed: another refund on this booking is still being sent. Try again in a few minutes.",
  },
};

/**
 * The answer a door gives when another door's refund marker already holds the
 * payment, with nothing committed: a marker still retrying clears itself once
 * its refund completes; one that spent its attempts, or that a live dispute
 * holds, waits for support, who settle it through an ops refund door.
 */
export async function heldMarkerRefusal(
  tx: Pick<Tx, "payment">,
  paymentId: string,
  context: Record<string, unknown> = {},
  subject: HeldMarkerSubject = "booking",
): Promise<Refusal> {
  const held = await tx.payment.findUnique({
    where: { id: paymentId },
    select: {
      refundOwedKey: true,
      refundOwedAttempts: true,
      disputes: {
        where: { status: { notIn: DISPUTE_INACTIVE_FOR_GATING } },
        select: { id: true },
      },
    },
  });
  const stuck =
    (held?.refundOwedAttempts ?? 0) >= MAX_REFUND_OWED_ATTEMPTS ||
    (held?.disputes.length ?? 0) > 0;
  if (stuck) {
    return new Refusal({
      code: REFUND_NEEDS_SUPPORT,
      httpStatus: 409,
      userMessage: HELD_MARKER_COPY[subject].needsSupport,
      devMessage: `Payment ${paymentId} holds a stuck refund marker; refused`,
      context: { ...context, paymentId, heldKey: held?.refundOwedKey, subject },
    });
  }
  return new Refusal({
    code: REFUND_IN_PROGRESS,
    httpStatus: 409,
    userMessage: HELD_MARKER_COPY[subject].inProgress,
    devMessage: `Payment ${paymentId} already owes another door's refund; refused`,
    context: { ...context, paymentId, heldKey: held?.refundOwedKey, subject },
  });
}

/** Another door's refund still owns the payment, so this one waits: a job leaves its work undone and tries again on its next pass. */
export const waitsForOtherRefund = (error: unknown): boolean =>
  error instanceof Refusal &&
  (error.code === REFUND_IN_PROGRESS || error.code === REFUND_NEEDS_SUPPORT);

/**
 * The held-marker refusal as an operator reads it (ADMIN or STAFF): which
 * payment holds which refund, and the next step; `retry` names the operator's
 * own door (default: cancel the class, webinar or booking again). Null for any
 * other refusal.
 */
export function opsHeldMarkerMessage(
  refusal: Refusal,
  retry?: string,
): string | null {
  if (
    refusal.code !== REFUND_NEEDS_SUPPORT &&
    refusal.code !== REFUND_IN_PROGRESS
  )
    return null;
  const paymentId = refusal.context?.paymentId;
  if (typeof paymentId !== "string") return null;
  const heldKey = refusal.context?.heldKey;
  const from = typeof heldKey === "string" ? ` (${heldKey})` : "";
  const subject = refusal.context?.subject;
  if (subject === "session") {
    return refusal.code === REFUND_NEEDS_SUPPORT
      ? `The outcome was not changed: payment ${paymentId} has another refund${from} that needs a person. Settle it from Refunds → Needs human, then try again.`
      : `The outcome was not changed: payment ${paymentId} has another refund${from} still being sent. Try again in a few minutes.`;
  }
  const event = subject === "class" || subject === "webinar";
  const payment =
    event || subject === "seat"
      ? `Seat payment ${paymentId}`
      : `Payment ${paymentId}`;
  const target = event ? "the " + String(subject) : "this booking";
  const next = retry ?? `cancel ${target} again`;
  return refusal.code === REFUND_NEEDS_SUPPORT
    ? `${payment} has a refund still owed from another action${from}; settle it from Refunds → Needs human, then ${next}.`
    : `${payment} has a refund from another action${from} still being sent; wait for it to finish, then ${next}. If it fails, settle it by hand from Refunds → Needs human.`;
}

/**
 * The audit trail of a door a stuck marker refused, one row per payment and
 * marker, written after the refused transaction rolled back; a repeat finds
 * it. The ops queue reads stuck markers from the payment itself.
 */
export async function recordRefundNeedsSupport(
  refusal: Refusal,
): Promise<void> {
  if (refusal.code !== REFUND_NEEDS_SUPPORT) return;
  const paymentId = refusal.context?.paymentId;
  if (typeof paymentId !== "string") return;
  const heldKey = refusal.context?.heldKey;
  const correlationId = `${REFUND_NEEDS_SUPPORT_PREFIX}${paymentId}:${typeof heldKey === "string" ? heldKey : "unknown"}`;
  const standing = await prisma.systemEvent
    .findFirst({ where: { correlationId }, select: { id: true } })
    .catch(() => null);
  if (standing) return;
  await recordSystemEvent({
    category: "PAYMENT",
    severity: "WARN",
    message: `Payment ${paymentId} has a stuck refund owed; a booking change is waiting on support`,
    context: refusal.context,
    correlationId,
  });
}

/** Why a payout was cancelled when a marker landed on a payment it had batched. */
const OWED_REFUND_PAYOUT_CANCEL =
  "Cancelled: a refund is owed on a linked payment";

/**
 * Stamps one marker on the caller's transaction. The first writer wins: a
 * payment that already owes a refund keeps its marker and this returns false.
 * In the same transaction every payout of the payment whose send has not started
 * is cancelled; the marker keeps this payment's earnings out of the next batch.
 */
export async function stampRefundOwed(
  tx: Tx,
  marker: RefundOwedMarker,
): Promise<boolean> {
  if (marker.amountPaise !== null && marker.amountPaise <= 0) return false;
  // A class session owed under one occurrence's key is never stamped again under another's: the payment row is
  // locked first, so a racing reservation either is seen here or meets this lock.
  if (sessionKeyOccurrence(marker.key, marker.paymentId)) {
    await tx.$queryRaw`SELECT id FROM "Payment" WHERE id = ${marker.paymentId} FOR UPDATE`;
    if (
      await sessionKeyAlreadyReturned(tx, {
        paymentId: marker.paymentId,
        key: marker.key,
        stampPaise: marker.amountPaise ?? undefined,
      })
    ) {
      throw new RefundValidationError(
        SESSION_ALREADY_REFUNDED_MESSAGE,
        "SESSION_ALREADY_REFUNDED",
      );
    }
  }
  const { count } = await tx.payment.updateMany({
    where: { id: marker.paymentId, ...STAMPABLE },
    data: {
      refundOwedKey: marker.key,
      refundOwedPaise: marker.amountPaise,
      refundOwedReason: marker.reason,
      refundOwedAt: new Date(),
      refundOwedAttempts: marker.attempts ?? 0,
      refundOwedNextAt: null,
    },
  });
  if (count !== 1) return false;
  await cancelOpenPayoutsForPayment(
    tx,
    marker.paymentId,
    OWED_REFUND_PAYOUT_CANCEL,
  );
  return true;
}

/**
 * A dispute decided against the platform returned `returnedPaise` through the
 * bank, so a refund this payment already owes comes off by it: reduced by CAS
 * on the marker's key and amount, cleared when nothing is left. A marker
 * stamped while the figure was unknown was stamped whole, so it is netted too;
 * a credit restoration carries no amount and an incident's refund is its own
 * obligation, so both are left alone. Answers the part of `returnedPaise` no
 * marker absorbed.
 */
export async function netOwedOfDisputeReturn(
  tx: Pick<Tx, "payment">,
  paymentId: string,
  returnedPaise: number,
): Promise<number> {
  if (returnedPaise <= 0) return 0;
  const row = await tx.payment.findUnique({
    where: { id: paymentId },
    select: { refundOwedKey: true, refundOwedPaise: true },
  });
  if (
    !row?.refundOwedKey ||
    row.refundOwedPaise === null ||
    row.refundOwedKey.startsWith(INCIDENT_REFUND_KEY_PREFIX)
  ) {
    return returnedPaise;
  }
  const owedPaise = Number(row.refundOwedPaise);
  const leftPaise = owedPaise - returnedPaise;
  const netted = await tx.payment.updateMany({
    where: {
      id: paymentId,
      refundOwedKey: row.refundOwedKey,
      refundOwedPaise: owedPaise,
    },
    data: leftPaise > 0 ? { refundOwedPaise: leftPaise } : CLEARED_MARKER,
  });
  return netted.count === 1 ? Math.max(0, -leftPaise) : returnedPaise;
}

/** A door's refund that another door's owed refund already held: the door added nothing. */
export type OwedRefundAlreadyHeld = {
  paymentId: string;
  /** The key this door would have stamped. */
  key: string;
  heldKey: string;
  /** Null is the full remaining balance. */
  heldPaise: number | null;
  /** The operator-facing explanation. */
  note: string;
};

/**
 * Stamps the door's marker; when another door's owed refund already holds the
 * payment (first writer wins), records in the caller's transaction that this
 * action added nothing, holds the payment's earnings for the hand top-up, and
 * answers what holds it.
 */
export async function stampOwedOrHeld(
  tx: Tx,
  marker: RefundOwedMarker,
): Promise<OwedRefundAlreadyHeld | null> {
  if (await stampRefundOwed(tx, marker)) return null;
  return heldBy(tx, marker);
}

/** The operator-facing line for a door whose refund another door's owed refund already held. */
export function owedAlreadyHeldNote(
  paymentId: string,
  heldKey: string,
  heldPaise: number | null,
): string {
  return `A refund of ${heldPaise === null ? "the full balance" : rupees(heldPaise)} was already owed on payment ${paymentId} for another reason (${heldKey}), so this action added nothing to it. Refund any difference by hand.`;
}

/** What holds the payment instead of `marker`, recorded as an ops event; null when nothing else does. */
async function heldBy(
  tx: Tx,
  marker: RefundOwedMarker,
): Promise<OwedRefundAlreadyHeld | null> {
  const row = await tx.payment.findUnique({
    where: { id: marker.paymentId },
    select: { id: true, refundOwedKey: true, refundOwedPaise: true },
  });
  return row ? reportHeld(tx, marker, row) : null;
}

/** The ops instruction for a door's refund another door's owed refund held: what to pay by hand. */
export function handTopUpCopy(owedPaise: number, held: boolean): string {
  const remaining = `the remaining ${rupees(owedPaise)}`;
  return held
    ? `Another refund is still owed on this payment; refund ${remaining} by hand, then release the hold.`
    : `Another refund is still owed on this payment; refund ${remaining} by hand.`;
}

/**
 * What the losing door still adds on top of the holding marker: its own amount
 * (a full-balance door: everything left), capped at the balance the holding
 * marker leaves. Zero when a full-balance marker already covers it.
 */
async function topUpOwedPaise(
  tx: Tx,
  marker: RefundOwedMarker,
  held: { key: string; paise: number | null },
): Promise<number> {
  if (held.paise === null) return 0;
  const payment = await oneAtSessionPrice(
    tx,
    await tx.payment.findUnique({
      where: { id: marker.paymentId },
      select: {
        id: true,
        amountPaise: true,
        paymentIntent: true,
        ...REFUNDABLE_BALANCE_SELECT,
      },
    }),
  );
  if (!payment) return 0;
  // A holding refund already sent (or in flight) is in the balance; never subtract it twice.
  const sent = await tx.refund.findFirst({
    where: {
      dedupeKey: held.key,
      status: { in: [RefundStatus.SUCCEEDED, RefundStatus.PENDING] },
    },
    select: { id: true },
  });
  const left =
    owedBalancePaise(Number(payment.amountPaise), payment) -
    (sent ? 0 : held.paise);
  return Math.max(0, Math.min(marker.amountPaise ?? left, left));
}

async function reportHeld(
  tx: Tx,
  marker: RefundOwedMarker,
  row: { refundOwedKey: string | null; refundOwedPaise: number | null },
): Promise<OwedRefundAlreadyHeld | null> {
  const heldKey = row.refundOwedKey;
  if (!heldKey || heldKey === marker.key) return null;
  const heldPaise =
    row.refundOwedPaise === null ? null : Number(row.refundOwedPaise);
  const held = {
    paymentId: marker.paymentId,
    key: marker.key,
    heldKey,
    heldPaise,
    note: owedAlreadyHeldNote(marker.paymentId, heldKey, heldPaise),
  };
  const owedPaise = await topUpOwedPaise(tx, marker, {
    key: heldKey,
    paise: heldPaise,
  });
  // Nothing to add on top of the holding marker: no ops row, no hold.
  if (owedPaise <= 0) return held;
  const correlationId = `${OWED_ALREADY_HELD_PREFIX}${marker.paymentId}:${marker.key}`;
  // The event is the needs-human row: written once per payment and door key, with the door's commit.
  const standing = await tx.systemEvent.findFirst({
    where: { correlationId },
    select: { id: true },
  });
  if (!standing) {
    await recordSystemEvent({
      category: "PAYMENT",
      severity: "WARN",
      message: held.note,
      context: { ...held, reason: marker.reason, owedPaise },
      correlationId,
      db: tx,
      strict: true,
    });
  }
  await holdForPersonsAnswer(tx, [
    {
      paymentId: marker.paymentId,
      sourceRef: correlationId,
      note: handTopUpCopy(owedPaise, true),
    },
  ]);
  return held;
}

/** For a batch the caller already stamped: the markers another door's owed refund held instead, in one read. */
export async function heldInsteadOf(
  tx: Tx,
  markers: readonly RefundOwedMarker[],
): Promise<OwedRefundAlreadyHeld[]> {
  if (markers.length === 0) return [];
  const rows = await tx.payment.findMany({
    where: {
      id: { in: markers.map((m) => m.paymentId) },
      refundOwedKey: { not: null },
    },
    select: { id: true, refundOwedKey: true, refundOwedPaise: true },
  });
  const byId = new Map(rows.map((r) => [r.id, r]));
  const held: OwedRefundAlreadyHeld[] = [];
  for (const marker of markers) {
    const row = byId.get(marker.paymentId);
    const h = row ? await reportHeld(tx, marker, row) : null;
    if (h) held.push(h);
  }
  return held;
}

/**
 * Stamps many markers in one statement, so a whole roster costs one round trip
 * inside the caller's transaction instead of one per seat. `ANY` uses the id index
 * and `::text` matches each row, whether the id column is text or uuid. The unsent payouts
 * that batched any of these payments' earnings are cancelled in one more pass.
 */
export async function stampRefundsOwed(
  tx: Tx,
  markers: readonly RefundOwedMarker[],
): Promise<number> {
  const due = markers.filter(
    (m) => m.amountPaise === null || m.amountPaise > 0,
  );
  if (due.length === 0) return 0;
  const ids = due.map((m) => m.paymentId);
  const keys = due.map((m) => m.key);
  const owed = due.map((m) => m.amountPaise);
  const reasons = due.map((m) => m.reason);
  // The rows are locked in id order, as every door and mint locks them.
  const stamped = await tx.$executeRaw(Prisma.sql`
    UPDATE "Payment" AS p
    SET "refundOwedKey" = v.key,
        "refundOwedPaise" = v.owed,
        "refundOwedReason" = v.reason,
        "refundOwedAt" = now(),
        "refundOwedAttempts" = 0,
        "refundOwedNextAt" = NULL,
        "updatedAt" = now()
    FROM unnest(${ids}::text[], ${keys}::text[], ${owed}::bigint[], ${reasons}::text[])
      AS v(id, key, owed, reason)
    WHERE p."id" IN (
        SELECT "id" FROM "Payment" WHERE "id" = ANY(${ids}) ORDER BY "id" FOR UPDATE
      ) AND p."id"::text = v.id
      AND p."refundOwedKey" IS NULL
      AND p."paymentStatus" = 'SUCCEEDED'
      AND p."deletedAt" IS NULL`);
  // A payment in the roster that lost its stamp already carries another door's marker.
  if (stamped > 0) {
    await cancelOpenPayoutsForPayments(tx, ids, OWED_REFUND_PAYOUT_CANCEL);
  }
  return stamped;
}

export type RefundOwedOutcome =
  /** Money moved now, or the gateway is still settling it (a PENDING refund); the marker clears once it settles. */
  | { kind: "refunded"; refund: DrivenRefund }
  /** An earlier drive under this key already refunded it. */
  | { kind: "replayed"; refund: DrivenRefund }
  /** Nothing is left to refund, or an operator's hand refund settled it; the marker is cleared. */
  | { kind: "settled" }
  /** It waits: a live dispute owns the payment, a settled one has no figure yet, or the marker or its balance moved since the drive read it. */
  | {
      kind: "blocked";
      by:
        | "dispute"
        | "dispute-figure"
        | "marker-changed"
        | "session-refund-pending";
    }
  /** Kept for the sweep; `stuck` once the attempt budget is spent, `permanent` when no retry can succeed. */
  | { kind: "failed"; error: unknown; stuck: boolean; permanent: boolean };

export type DrivenRefund = {
  refundId: string;
  amountRefundedPaise: number;
  rail?: FundingRail;
  status?: "SUCCEEDED" | "PENDING";
};

/**
 * Drives one marker through the refund front door under its own key, outside
 * any transaction. Never throws: a failure is counted on the marker and left
 * for the retry-auto-refunds sweep.
 */
export async function driveRefundOwed(
  marker: RefundOwedMarker,
  opts: { initiatedByUserId?: string | null } = {},
): Promise<RefundOwedOutcome> {
  // The marker's amount is a cap the drive may lower, so a replay matches on the payment.
  const replayed = async (): Promise<RefundOwedOutcome | null> => {
    const prior = await findDedupedRefund(marker.key, {
      paymentId: marker.paymentId,
    });
    if (!prior) return null;
    if (prior.status !== "PENDING") await clearRefundOwed(marker);
    return {
      kind: "replayed",
      refund: {
        refundId: prior.refundId,
        amountRefundedPaise: prior.amountRefundedPaise,
        ...(prior.rail && { rail: prior.rail }),
        status: prior.status,
      },
    };
  };
  try {
    const prior = await replayed();
    if (prior) return prior;
    if (await awaitsDisputeFigure(prisma, marker.paymentId)) {
      return endEmptyDrive(marker, "rest");
    }
    const due = await sessionShareDue(marker);
    if (typeof due !== "number" && due !== null) return due;
    const refund = await refundUpToBalance(
      marker,
      opts,
      due === null ? marker.amountPaise : due,
    );
    if (refund === null) return endEmptyDrive(marker, "settle");
    if (refund.status !== "PENDING") await clearRefundOwed(marker);
    return { kind: "refunded", refund };
  } catch (error) {
    if (error instanceof RefundValidationError) {
      // Nothing is owed on a price-free seat or a payment already made whole.
      if (
        error.code === "ALREADY_FULLY_REFUNDED" ||
        error.code === "PRICE_FREE_PAYMENT"
      ) {
        return endEmptyDrive(marker, "settle");
      }
      if (error.code === "REFUND_BLOCKED_BY_DISPUTE")
        return { kind: "blocked", by: "dispute" };
      if (error.code === OWED_AWAITS_DISPUTE_FIGURE)
        return endEmptyDrive(marker, "rest");
      // An operator's hand refund cleared the marker, or reduced it for the next drive.
      if (error.code === "OWED_MARKER_SETTLED") return { kind: "settled" };
      if (error.code === "OWED_MARKER_CHANGED")
        return { kind: "blocked", by: "marker-changed" };
      // A racing drive clamped the cap and spent the key first: its refund is this marker's.
      if (error.code === "IDEMPOTENCY_KEY_REUSED") {
        const winner = await readOrNull(replayed);
        if (winner) return winner;
      }
    }
    // The drive's own refund is still PENDING (an ambiguous gateway answer, or
    // a settle that failed after the gateway took it): reconcile settles it by
    // lookup, so the drive spends no attempt on it.
    const inFlight = await pendingReservation(marker);
    if (inFlight) return { kind: "refunded", refund: inFlight };
    // The gateway has no such payment, or more would go out than was cleared: no retry can succeed.
    const permanent =
      (error instanceof RefundGatewayError &&
        (error.gatewayCode === GATEWAY_NOT_FOUND ||
          error.gatewayCode === REFUND_TOO_OLD)) ||
      (error instanceof RefundValidationError &&
        error.code === MEMBER_PAID_SINCE_CLEARED);
    // The transaction that failed the drive's own refund may have counted it.
    const now = await readOrNull(() =>
      prisma.payment.findUnique({
        where: { id: marker.paymentId },
        select: { refundOwedKey: true, refundOwedAttempts: true },
      }),
    );
    const read = marker.attempts ?? 0;
    if (now?.refundOwedKey === marker.key && now.refundOwedAttempts > read) {
      const spent = now.refundOwedAttempts >= MAX_REFUND_OWED_ATTEMPTS;
      const stuck =
        spent ||
        (permanent &&
          (await countFailedAttempt(
            { ...marker, attempts: now.refundOwedAttempts },
            error,
            true,
          )));
      return { kind: "failed", error, stuck, permanent };
    }
    const stuck = await countFailedAttempt(marker, error, permanent);
    return { kind: "failed", error, stuck, permanent };
  }
}

/** How long a session-share marker rests while another refund naming its session is in flight. */
const SESSION_REFUND_RECHECK_MS = 60 * 60_000;

/** The session a plan's late expert-absent marker pays for: an `expert-absent:` key with an amount. */
function sessionShareOf(marker: RefundOwedMarker): string | null {
  if (marker.amountPaise === null) return null;
  return /^expert-absent:([^:]+):pay:/.exec(marker.key)?.[1] ?? null;
}

/** The hand-settlement facts a refund row records against the owed marker it settled. */
const HAND_SETTLEMENT = refundMetadataSchema.pick({
  settledOwed: true,
  settledOwedRestoredKey: true,
  settledOwedRestoredPaise: true,
  settledOwedResettled: true,
});

/**
 * What a refund already took off this marker's stored amount by hand settlement: its own
 * `settledOwed`, or its give-back taken again under the key it was restored to. Pure.
 */
export function takenOffMarkerPaise(
  metadata: unknown,
  markerKey: string,
): number {
  const meta = HAND_SETTLEMENT.safeParse(metadata ?? {});
  if (!meta.success) return 0;
  const { settledOwed, settledOwedResettled, settledOwedRestoredKey } =
    meta.data;
  if (settledOwed?.key === markerKey) return settledOwed.settledPaise;
  return settledOwedResettled && settledOwedRestoredKey === markerKey
    ? (meta.data.settledOwedRestoredPaise ?? 0)
    : 0;
}

/**
 * A plan session's late expert-absent marker: it waits while another refund naming the session
 * is in flight, then answers what the session still lacks, or clears the marker when nothing is.
 * Null for any other marker.
 */
async function sessionShareDue(
  marker: RefundOwedMarker,
): Promise<number | null | RefundOwedOutcome> {
  const occurrenceId = sessionShareOf(marker);
  if (occurrenceId === null || marker.amountPaise === null) return null;
  const named = (
    await prisma.refund.findMany({
      where: {
        paymentId: marker.paymentId,
        dedupeKey: { not: marker.key },
        status: { in: [RefundStatus.PENDING, RefundStatus.SUCCEEDED] },
      },
      select: {
        dedupeKey: true,
        status: true,
        amountPaise: true,
        metadata: true,
      },
    })
  ).filter(
    (r) => !!r.dedupeKey && refundNamesSession(r.dedupeKey, occurrenceId),
  );
  const held = {
    id: marker.paymentId,
    refundOwedKey: marker.key,
    refundOwedPaise: marker.amountPaise,
  };
  if (named.some((r) => r.status === RefundStatus.PENDING)) {
    await prisma.payment.updateMany({
      where: held,
      data: {
        refundOwedNextAt: new Date(Date.now() + SESSION_REFUND_RECHECK_MS),
      },
    });
    return { kind: "blocked", by: "session-refund-pending" };
  }
  // The stored amount is what is still owed after hand settlements; a refund by name is netted only for what it did not take off it.
  const due =
    marker.amountPaise -
    named.reduce(
      (sum, r) =>
        sum +
        Math.max(
          0,
          Number(r.amountPaise) - takenOffMarkerPaise(r.metadata, marker.key),
        ),
      0,
    );
  if (due > 0) return due;
  const cleared = await prisma.payment.updateMany({
    where: held,
    data: CLEARED_MARKER,
  });
  return cleared.count === 1
    ? { kind: "settled" }
    : { kind: "blocked", by: "marker-changed" };
}

/** A read the never-throwing drive can lose: a failure reads as nothing found. */
async function readOrNull<T>(read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch {
    return null;
  }
}

/** The drive's own refund under the marker's key, on the marker's payment, while it is still PENDING, else null. */
async function pendingReservation(
  marker: Pick<RefundOwedMarker, "key" | "paymentId">,
): Promise<DrivenRefund | null> {
  const row = await readOrNull(() =>
    prisma.refund.findUnique({
      where: { dedupeKey: marker.key },
      select: { id: true, paymentId: true, amountPaise: true, status: true },
    }),
  );
  // An incident key names no payment, so a row under it may belong to another payment.
  if (
    row?.status !== RefundStatus.PENDING ||
    row.paymentId !== marker.paymentId
  )
    return null;
  return {
    refundId: row.id,
    amountRefundedPaise: Number(row.amountPaise),
    status: "PENDING",
  };
}

/**
 * Refunds the marker through the front door. A fixed amount that a later
 * refund pushed past the balance is retried once at what is still refundable;
 * null when nothing is left.
 */
async function refundUpToBalance(
  marker: RefundOwedMarker,
  opts: { initiatedByUserId?: string | null },
  /** Less than the marker when a session-share marker was partly paid by name; the marker as stored still guards the refund. */
  amountPaise: number | null = marker.amountPaise,
): Promise<DrivenRefund | null> {
  const refundOnce = (amountPaise: number | null) =>
    refundBookingPayment({
      paymentId: marker.paymentId,
      // No amount is the front door's full-balance call, the credits rail's only shape.
      ...(amountPaise === null ? {} : { amountPaise }),
      dedupeKey: marker.key,
      owedMarker: { key: marker.key, amountPaise: marker.amountPaise },
      ...(isGoodwillOwedKey(marker.key)
        ? { purpose: "GOODWILL" as const }
        : {}),
      reason: marker.reason,
      initiatedByUserId: opts.initiatedByUserId ?? null,
      // One session's refund never ends the seat, however it is sent; an incident's, or the refund of a class that is over,
      // ends it only when it returns everything left.
      ...(isSessionRefundKey(marker.key) ? { keepSeat: true } : {}),
      ...(marker.key.startsWith(INCIDENT_REFUND_KEY_PREFIX) ||
      marker.key.startsWith(CLASS_END_REFUND_KEY_PREFIX)
        ? { keepSeatIfPartial: true }
        : {}),
    });
  try {
    return await refundOnce(amountPaise);
  } catch (error) {
    if (
      amountPaise === null ||
      !(error instanceof RefundValidationError) ||
      error.code !== "AMOUNT_EXCEEDS_REFUNDABLE"
    ) {
      throw error;
    }
    const refundable = await refundablePaiseOf(marker.paymentId);
    if (refundable <= 0) return null;
    return refundOnce(Math.min(amountPaise, refundable));
  }
}

/** The payment's refundable balance as it stands now. */
async function refundablePaiseOf(paymentId: string): Promise<number> {
  const row = await prisma.payment.findUnique({
    where: { id: paymentId },
    select: { amountPaise: true, ...REFUNDABLE_BALANCE_SELECT },
  });
  return row ? refundableBalancePaise(Number(row.amountPaise), row) : 0;
}

/** Clears the marker by CAS on its key; a lost clear is re-settled by the sweep's replay. */
async function clearRefundOwed(marker: RefundOwedMarker): Promise<void> {
  await prisma.payment
    .updateMany({
      where: { id: marker.paymentId, refundOwedKey: marker.key },
      data: CLEARED_MARKER,
    })
    .catch((err: unknown) => {
      console.warn(
        `[refund-owed] clear failed for payment ${marker.paymentId}:`,
        err instanceof Error ? err.message : String(err),
      );
    });
}

/**
 * Counts one failed drive by CAS on the attempt it read and schedules the
 * sweep's next drive; a permanent failure spends the whole budget at once.
 * Only the drive that hits the cap pages.
 */
async function countFailedAttempt(
  marker: RefundOwedMarker,
  error: unknown,
  permanent: boolean,
): Promise<boolean> {
  const attempts = marker.attempts ?? 0;
  const { counted, stuck } = await bumpOwedAttempt(prisma, {
    paymentId: marker.paymentId,
    key: marker.key,
    owedPaise: marker.amountPaise,
    attempts,
    permanent,
  }).catch(() => ({ counted: false, ...nextAttempt(attempts, permanent) }));
  if (counted && stuck) {
    let why = `failed ${attempts + 1} times`;
    if (error instanceof RefundGatewayError && permanent) {
      why = "names a payment the gateway does not know";
    } else if (permanent) why = "would send more than was cleared";
    await recordSystemErrorSafe({
      organizationId: null,
      category: "PAYMENT",
      summary: `Refund owed on payment ${marker.paymentId} ${why} — refund by hand`,
      err: error,
      context: {
        paymentId: marker.paymentId,
        key: marker.key,
        owedPaise: marker.amountPaise,
        gatewayCode:
          error instanceof RefundGatewayError ? error.gatewayCode : undefined,
      },
    });
  }
  return stuck;
}
