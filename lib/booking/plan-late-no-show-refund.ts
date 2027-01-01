/**
 * A session found not held on a plan that had already closed counting it as
 * held, or had been cancelled while it waited for its verdict: the learner is refunded that session's share once, under
 * the session's own key (`expertAbsentRefundKey`) through the owed-refund
 * marker, less what a refund naming the session has already paid. The marker
 * carries the whole share; its drive waits while another refund naming the
 * session is in flight and pays only what is still missing
 * (`driveRefundOwed`). The refund cascade takes it off the plan's earnings like
 * any other refund. A plan paid wholly in referral credit is returned whole or
 * not at all, so one session of several goes to an operator.
 */
import {
  type MemberReturn,
  planPricing,
} from "@/lib/payments/billing/plan-payers-read";
import { coverWithGoodwill } from "@/lib/payments/operations/goodwill-cost";
import { goodwillRoomPaise } from "./plan-advances";
import type { Tx } from "@/lib/prisma";
import { recordSystemEvent } from "@/lib/enterprise/system-events";
import { isFreeCreditIntent } from "@/lib/payments/funding-rail";
import { owedBalancePaise } from "@/lib/payments/refundable-balance";
import { creditStillUsedPaise } from "@/lib/payments/operations/credit-plan-return";
import {
  holdForCreditReturnTx,
  openCreditItemsOn,
} from "@/lib/payments/operations/partial-credit";
import { PARTIAL_CREDIT_PREFIX } from "@/lib/payments/operations/refund-purpose";
import {
  heldMarkerRefusal,
  stampRefundOwed,
  type RefundOwedMarker,
} from "@/lib/payments/operations/refund-owed";
import { expertAbsentRefundKey } from "./expert-absent-refund";
import { refundNamesSession } from "./plan-no-show-rules";
import { PLAN_SESSION_SELECT, planSessionPaise } from "./plan-session-price";

export interface LateNoShowRefund {
  /** Something is still owed for the session: by these markers, or an operator's credit return. */
  owes: boolean;
  /** Any of it is referral credit a person sizes, so no refund may be promised. */
  reviewed: boolean;
  /** Markers this commit stamped, for the caller to drive after it. */
  markers: RefundOwedMarker[];
}

type PaymentRefund = {
  amountPaise: number;
  status: string;
  dedupeKey: string | null;
};

/**
 * What one payment still owes for the session: `sharePaise`, its price, less the refunds naming the session that
 * have succeeded, capped at the balance it would hold if a refund by name still in flight failed.
 */
export function lateNoShowRefundPaise(
  payment: {
    amountPaise: number;
    refunds: readonly PaymentRefund[];
    disputes: readonly {
      amountPaise: number;
      status: string;
      deductedAmountPaise: number | null;
    }[];
  },
  occurrenceId: string,
  sharePaise: number,
): number {
  const named = (r: PaymentRefund) =>
    !!r.dedupeKey && refundNamesSession(r.dedupeKey, occurrenceId);
  const paidForSession = payment.refunds
    .filter((r) => named(r) && r.status === "SUCCEEDED")
    .reduce((sum, r) => sum + r.amountPaise, 0);
  return Math.max(
    0,
    Math.min(
      sharePaise - paidForSession,
      owedBalancePaise(payment.amountPaise, {
        refunds: payment.refunds.filter(
          (r) => !(named(r) && r.status === "PENDING"),
        ),
        disputes: [...payment.disputes],
      }),
    ),
  );
}

/** Queues one session of a credit-paid booking for an operator's credit return, once per session, and holds the pay it leaves in doubt until it is answered. */
export async function queuePartialCreditReturn(
  tx: Tx,
  args: {
    paymentId: string;
    appointmentId: string;
    occurrenceId: string;
    sessionsTotal: number;
  },
): Promise<void> {
  const correlationId = `${PARTIAL_CREDIT_PREFIX}${args.paymentId}`;
  const queued = await tx.systemEvent.findFirst({
    where: {
      correlationId,
      context: { path: ["occurrenceId"], equals: args.occurrenceId },
    },
    select: { id: true },
  });
  if (queued) return;
  await recordSystemEvent({
    db: tx,
    strict: true,
    category: "BOOKING",
    severity: "WARN",
    message: `Credit seat ${args.paymentId} needs a partial credit return`,
    context: {
      paymentId: args.paymentId,
      appointmentId: args.appointmentId,
      occurrenceId: args.occurrenceId,
      sessionsTotal: args.sessionsTotal,
      sessionsUnused: 1,
    },
    correlationId,
  });
  if ((await openCreditItemsOn(tx, [args.paymentId])).length > 0) {
    await holdForCreditReturnTx(tx, args.paymentId);
  }
}

/** What one session a closed plan had counted as held is worth to its payment, and to a member who paid for an extra one. */
export async function lateSessionShare(
  tx: Tx,
  payment: { id: string; amountPaise: number; organizationId: string | null },
  session: Omit<Parameters<typeof planSessionPaise>[0], "amountPaise">,
): Promise<{ sharePaise: number; member: MemberReturn[] }> {
  const pricing = await planPricing(tx, payment);
  const readAs = (reading: "held" | "owed") =>
    pricing.atClose(new Map([[session.sessionId, reading]]));
  const before = await readAs("held");
  const after = await readAs("owed");
  return {
    sharePaise:
      planSessionPaise({ ...session, amountPaise: pricing.salePaise }) +
      after.adjustPaise -
      before.adjustPaise,
    member: pricing.memberReturns(after.memberParts),
  };
}

/**
 * Stamps what each payment owes for the session on the ruling's transaction. While another refund still owns a payment's
 * marker this throws its refusal, so the ruling writes nothing and is tried again once that refund is done.
 */
export async function oweLateNoShowRefundTx(
  tx: Tx,
  args: {
    appointmentId: string;
    occurrenceId: string;
    sessionsTotal: number;
    /** When the plan closed, if its history says so. */
    closedAt: Date | null;
    reason: string;
  },
): Promise<LateNoShowRefund> {
  const payments = await tx.payment.findMany({
    where: {
      appointmentId: args.appointmentId,
      paymentStatus: "SUCCEEDED",
      deletedAt: null,
    },
    select: {
      id: true,
      organizationId: true,
      amountPaise: true,
      paymentIntent: true,
      refundOwedKey: true,
      goodwillCoveredPaise: true,
      refunds: {
        select: {
          amountPaise: true,
          status: true,
          dedupeKey: true,
          purpose: true,
        },
      },
      disputes: {
        select: { amountPaise: true, status: true, deductedAmountPaise: true },
      },
    },
  });
  const sessions = await tx.appointmentOccurrence.findMany({
    where: { appointmentId: args.appointmentId },
    select: PLAN_SESSION_SELECT,
  });
  const owed: LateNoShowRefund = { owes: false, reviewed: false, markers: [] };
  for (const payment of payments) {
    const key = expertAbsentRefundKey(args.occurrenceId, payment.id);
    // This ruling's own refund is owed, in flight or made: nothing more.
    if (
      payment.refundOwedKey === key ||
      payment.refunds.some((r) => r.dedupeKey === key && r.status !== "FAILED")
    ) {
      continue;
    }
    const { sharePaise } = await lateSessionShare(tx, payment, {
      sessionsTotal: args.sessionsTotal,
      sessionId: args.occurrenceId,
      sessions,
      closedAt: args.closedAt,
    });
    const credit =
      payment.amountPaise === 0 && isFreeCreditIntent(payment.paymentIntent);
    if (credit) {
      if ((await creditStillUsedPaise(tx, payment.id)) <= 0) continue;
      owed.owes = true;
      if (args.sessionsTotal > 1) {
        owed.reviewed = true;
        await queuePartialCreditReturn(tx, {
          paymentId: payment.id,
          appointmentId: args.appointmentId,
          occurrenceId: args.occurrenceId,
          sessionsTotal: args.sessionsTotal,
        });
        continue;
      }
    } else {
      const due = lateNoShowRefundPaise(payment, args.occurrenceId, sharePaise);
      await coverWithGoodwill(tx, {
        paymentId: payment.id,
        owedPaise: lateNoShowRefundPaise(
          {
            ...payment,
            refunds: payment.refunds.filter((r) => r.purpose !== "GOODWILL"),
          },
          args.occurrenceId,
          sharePaise,
        ),
        sendsPaise: due,
        goodwillPaise: goodwillRoomPaise(payment),
        key,
        reason: args.reason,
      });
      if (due <= 0) continue;
      owed.owes = true;
    }
    // The whole share (for credit, the whole return): the drive nets a refund by name.
    const marker: RefundOwedMarker = {
      paymentId: payment.id,
      amountPaise: credit ? null : sharePaise,
      key,
      reason: args.reason,
    };
    if (!(await stampRefundOwed(tx, marker))) {
      throw await heldMarkerRefusal(
        tx,
        payment.id,
        { occurrenceId: args.occurrenceId },
        "session",
      );
    }
    owed.markers.push(marker);
  }
  return owed;
}
