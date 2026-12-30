/**
 * What a plan's payment already gave back in money, with no session taken off the plan, towards what the plan
 * still owes. Every reader that nets such money (a cancel, the plan end, an outage found after the close) asks
 * here, so they agree. A refund a person marked as goodwill is on top and never counts; one with no mark counts.
 */
import type { Prisma } from "@prisma/client";

import type { Tx } from "@/lib/prisma";
import { namesKnownObligation } from "@/lib/payments/operations/refund-purpose";
import { lockPayoutsOf } from "@/lib/payments/payouts/unsent-payout";
import { handRecordedPaise } from "@/lib/payments/operations/top-up-record";
import { INCIDENT_REFUND_KEY_PREFIX } from "./incident-keys";
import {
  refundPaidForPaise,
  returnsUndeliveredSessionsOf,
} from "./class-series";

export const PLAN_REFUND_SELECT = {
  amountPaise: true,
  status: true,
  dedupeKey: true,
  metadata: true,
  purpose: true,
  createdAt: true,
  supportRecommendation: { select: { sessionsRemoved: true } },
} satisfies Prisma.RefundSelect;

type PlanRefund = Omit<
  Prisma.RefundGetPayload<{ select: typeof PLAN_REFUND_SELECT }>,
  "amountPaise"
> & { amountPaise: number | bigint };

const isLive = (r: { status: string }) =>
  r.status === "SUCCEEDED" || r.status === "PENDING";

/** Live refunds a person marked as goodwill, in paise: money no later refund of the plan is reduced by. */
export const goodwillPaise = (
  refunds: readonly {
    status: string;
    amountPaise: number | bigint;
    purpose: string | null;
  }[],
): number =>
  refunds
    .filter((r) => isLive(r) && r.purpose === "GOODWILL")
    .reduce((sum, r) => sum + Number(r.amountPaise), 0);

/** What one refund gave back beyond the obligation its key or its record names, unless it was goodwill or took a session off the plan. */
export function moneyOnlyPaise(
  refund: Omit<PlanRefund, "createdAt" | "status">,
): number {
  if (refund.purpose === "GOODWILL") return 0;
  const support = refund.supportRecommendation;
  if (
    support ? support.sessionsRemoved : namesKnownObligation(refund.dedupeKey)
  )
    return 0;
  return Math.max(
    0,
    Number(refund.amountPaise) - handRecordedPaise(refund.metadata),
  );
}

/**
 * The plan's advances, from its payment's refunds: single sessions refunded under their own key, and money-only
 * refunds. A session taken off the plan (`sessionsRefunded`) is counted there, never here. Pure.
 */
export function planAdvancesPaise(
  refunds: readonly PlanRefund[],
  paymentId: string,
  opts: {
    /** Only what was sent after this instant. */
    after?: Date;
    /** Leaves out what paid an obligation the caller counts itself. */
    except?: (key: string) => boolean;
  } = {},
): number {
  return refunds
    .filter((r) => isLive(r) && (!opts.after || r.createdAt > opts.after))
    .reduce(
      (sum, r) =>
        sum +
        refundPaidForPaise(
          r,
          paymentId,
          (key) =>
            returnsUndeliveredSessionsOf(key, paymentId) && !opts.except?.(key),
        ) +
        moneyOnlyPaise(r),
      0,
    );
}

/**
 * Locks the booking's payments, first in the closing or outage-pricing transaction: a hand refund already writing is waited for and read
 * as an advance, and one that writes later waits, restarts and meets the owed marker.
 * Order: payments by id, the unsettled payouts holding their shares, then the booking and its sessions.
 */
export async function lockBookingPayments(
  tx: Parameters<typeof lockPayoutsOf>[0],
  appointmentId: string,
): Promise<void> {
  const payments = await tx.$queryRaw<
    { id: string }[]
  >`SELECT id FROM "Payment" WHERE "appointmentId" = ${appointmentId} ORDER BY id FOR UPDATE`;
  await lockPayoutsOf(
    tx,
    payments.map((p) => p.id),
  );
}

/** {@link planAdvancesPaise} of the payment's refunds as they stand on the caller's client. */
export async function readPlanAdvancesPaise(
  db: Pick<Tx, "refund">,
  paymentId: string,
): Promise<number> {
  return planAdvancesPaise(
    await db.refund.findMany({
      where: { paymentId, status: { in: ["SUCCEEDED", "PENDING"] } },
      select: PLAN_REFUND_SELECT,
    }),
    paymentId,
  );
}

/** What refunds of sessions taken off the plan gave back: support's by session count, and an incident's. */
export async function readRemovedSessionsPaise(
  db: Pick<Tx, "refund">,
  paymentId: string,
): Promise<number> {
  const refunds = await db.refund.findMany({
    where: {
      paymentId,
      status: { in: ["SUCCEEDED", "PENDING"] },
      OR: [
        { supportRecommendation: { is: { sessionsRemoved: { gt: 0 } } } },
        { dedupeKey: { startsWith: INCIDENT_REFUND_KEY_PREFIX } },
      ],
    },
    select: { amountPaise: true },
  });
  return refunds.reduce((sum, r) => sum + Number(r.amountPaise), 0);
}

/** Goodwill given on the payment, sent or on its way, that has not covered money owed yet; 0 on a payment without any. */
export function goodwillRoomPaise(payment: {
  goodwillCoveredPaise: number;
  refunds: Parameters<typeof goodwillPaise>[0];
}): number {
  const given = goodwillPaise(payment.refunds);
  return given > 0 ? Math.max(0, given - payment.goodwillCoveredPaise) : 0;
}
