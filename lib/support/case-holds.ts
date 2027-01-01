/**
 * Support-case payout holds, carried by the shared EarningsHold model with
 * reason SUPPORT_CASE and the case id as its source. The case's timeline owns
 * the intent: the latest HOLD_APPLIED / HOLD_RELEASED event for a payment
 * (`toValue` = payment id) says whether the case still holds it, so earnings
 * created later for that payment are frozen too.
 */

import {
  EarningStatus,
  EarningsHoldReason,
  type SupportCaseEventKind,
} from "@prisma/client";

import type { Tx } from "@/lib/prisma";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import { paymentsBehindPay } from "@/lib/payments/payouts/pay-behind";
import { cancelOpenPayoutsForPayments } from "@/lib/payments/payouts/cancel-open-payouts";
import { lockPaymentsTx } from "@/lib/payments/payouts/payment-hold";
import {
  anyMayBeSent,
  lockPayoutsOf,
} from "@/lib/payments/payouts/unsent-payout";
import {
  EarningsHoldRaceError,
  HOLDABLE_EARNING_STATUSES,
  placeEarningsHolds,
  releaseEarningsHolds,
} from "@/lib/payments/payouts/earnings-holds";

const CASE_HOLDABLE: EarningStatus[] = [
  ...HOLDABLE_EARNING_STATUSES,
  EarningStatus.HELD,
];
const HOLD_EVENT_KINDS: SupportCaseEventKind[] = [
  "HOLD_APPLIED",
  "HOLD_RELEASED",
];
const SUPPORT_CASE = EarningsHoldReason.SUPPORT_CASE;

export interface HeldEarnings {
  expertEarningIds: string[];
  orgEarningIds: string[];
}

/** The payments whose pay a case on this one reaches. */
export async function payBehind(tx: Tx, paymentId: string): Promise<string[]> {
  const payment = await tx.payment.findUniqueOrThrow({
    where: { id: paymentId },
    select: { id: true, parentPaymentId: true },
  });
  return paymentsBehindPay(payment);
}

async function holdableEarningIds(tx: Tx, paymentIds: readonly string[]) {
  const where = {
    paymentId: { in: [...paymentIds] },
    status: { in: CASE_HOLDABLE },
  };
  const [expert, org] = [
    await tx.expertEarnings.findMany({ where, select: { id: true } }),
    await tx.organizationEarnings.findMany({ where, select: { id: true } }),
  ];
  return {
    expert: expert.map((row) => row.id),
    org: org.map((row) => row.id),
  };
}

async function placeCaseHold(
  tx: Tx,
  caseId: string,
  paymentId: string,
  note: string | null,
): Promise<HeldEarnings> {
  const ids = await holdableEarningIds(tx, await payBehind(tx, paymentId));
  const hold = { reason: SUPPORT_CASE, sourceRef: caseId, note };
  try {
    await placeEarningsHolds(tx, "expert", ids.expert, hold);
    await placeEarningsHolds(tx, "org", ids.org, hold);
  } catch (error) {
    if (error instanceof EarningsHoldRaceError)
      throw new OpsRefusal(
        "EARNING_CHANGED",
        "An earning changed while the hold was placed — reload and try again.",
      );
    throw error;
  }
  return { expertEarningIds: ids.expert, orgEarningIds: ids.org };
}

const payoutInFlight = () =>
  new OpsRefusal(
    "PAYOUT_IN_FLIGHT",
    "This pay is in a payout that went to the bank, or may have. Review that payout before applying this hold.",
  );

/**
 * Freezes the payment's unpaid earnings for the case: a payout whose send has
 * not started, claimed or not, is cancelled first and its other earnings go with
 * the next one; one that went to the bank, or may have, refuses the hold.
 */
export async function holdPaymentForCase(
  tx: Tx,
  input: { caseId: string; paymentId: string; note: string },
): Promise<HeldEarnings & { cancelledPayoutIds: string[] }> {
  const paymentIds = await payBehind(tx, input.paymentId);
  await lockPaymentsTx(tx, paymentIds);
  // Before anything is cancelled: a caller may record the refusal and commit.
  if (await anyMayBeSent(tx, await lockPayoutsOf(tx, paymentIds)))
    throw payoutInFlight();
  const cancelled = await cancelOpenPayoutsForPayments(
    tx,
    paymentIds,
    "Cancelled: linked payment is held for a support case",
  );
  const stillBatched =
    (await tx.expertEarnings.findFirst({
      where: { paymentId: { in: paymentIds }, status: EarningStatus.BATCHED },
      select: { id: true },
    })) ??
    (await tx.organizationEarnings.findFirst({
      where: { paymentId: { in: paymentIds }, status: EarningStatus.BATCHED },
      select: { id: true },
    }));
  if (stillBatched) throw payoutInFlight();
  const held = await placeCaseHold(
    tx,
    input.caseId,
    input.paymentId,
    input.note,
  );
  return {
    ...held,
    cancelledPayoutIds: [...cancelled.expert, ...cancelled.org],
  };
}

/** The pay a hold on this payment reaches and no other payment the case still holds does: one row stands for both. */
async function payHeldByItAlone(
  tx: Tx,
  caseId: string,
  paymentId: string,
): Promise<string[]> {
  const others = new Set<string>();
  for (const hold of activeHolds(await caseHoldEvents(tx, [caseId]))) {
    if (!hold.toValue || hold.toValue === paymentId) continue;
    for (const id of await payBehind(tx, hold.toValue)) others.add(id);
  }
  return (await payBehind(tx, paymentId)).filter((id) => !others.has(id));
}

/** Releases the case's active holds, on one payment or on all of them. */
export async function releaseCaseHoldRows(
  tx: Tx,
  input: { caseId: string; paymentId?: string; releasedById: string | null },
): Promise<HeldEarnings> {
  const paymentId = input.paymentId && {
    in: await payHeldByItAlone(tx, input.caseId, input.paymentId),
  };
  const onPayment = paymentId
    ? {
        OR: [
          { expertEarnings: { paymentId } },
          { organizationEarnings: { paymentId } },
        ],
      }
    : {};
  const active = await tx.earningsHold.findMany({
    where: {
      reason: SUPPORT_CASE,
      sourceRef: input.caseId,
      releasedAt: null,
      ...onPayment,
    },
    select: { expertEarningsId: true, organizationEarningsId: true },
  });
  const expert = active.flatMap((h) =>
    h.expertEarningsId ? [h.expertEarningsId] : [],
  );
  const org = active.flatMap((h) =>
    h.organizationEarningsId ? [h.organizationEarningsId] : [],
  );
  const match = { reasons: [SUPPORT_CASE], sourceRef: input.caseId };
  const opts = { releasedById: input.releasedById };
  const [c, o] = [
    await releaseEarningsHolds(tx, "expert", expert, match, opts),
    await releaseEarningsHolds(tx, "org", org, match, opts),
  ];
  return { expertEarningIds: c.released, orgEarningIds: o.released };
}

export interface CaseHoldEvent {
  id: string;
  caseId: string;
  kind: SupportCaseEventKind;
  toValue: string | null;
  note: string | null;
  createdAt: Date;
}

/** The hold events of these cases, newest first; optionally for some payments. */
export function caseHoldEvents(
  tx: Tx,
  caseIds: string[],
  paymentIds?: readonly string[],
): Promise<CaseHoldEvent[]> {
  return tx.supportCaseEvent.findMany({
    where: {
      caseId: { in: caseIds },
      kind: { in: HOLD_EVENT_KINDS },
      ...(paymentIds && { toValue: { in: [...paymentIds] } }),
    },
    orderBy: { createdAt: "desc" },
    select: {
      id: true,
      caseId: true,
      kind: true,
      toValue: true,
      note: true,
      createdAt: true,
    },
  });
}

/** The latest HOLD_APPLIED event per payment the case still holds. */
export function activeHolds(events: CaseHoldEvent[]): CaseHoldEvent[] {
  const latest = new Map<string, CaseHoldEvent>();
  for (const event of events) {
    const key = `${event.caseId}:${event.toValue ?? ""}`;
    if (!latest.has(key)) latest.set(key, event);
  }
  return [...latest.values()].filter((event) => event.kind === "HOLD_APPLIED");
}

export interface ReleasedCaseHold {
  holdId: string;
  paymentId: string | null;
}

/** Releases every hold the case still has, with a HOLD_RELEASED event per payment; returns the holds released. */
export async function releaseAllCaseHolds(
  tx: Tx,
  input: { caseId: string; actorId: string | null; note: string },
): Promise<ReleasedCaseHold[]> {
  const open = activeHolds(await caseHoldEvents(tx, [input.caseId]));
  if (open.length === 0) return [];
  await releaseCaseHoldRows(tx, {
    caseId: input.caseId,
    releasedById: input.actorId,
  });
  for (const hold of open) {
    await tx.supportCaseEvent.create({
      data: {
        caseId: input.caseId,
        actorId: input.actorId,
        kind: "HOLD_RELEASED",
        fromValue: hold.id,
        toValue: hold.toValue,
        note: input.note,
      },
    });
  }
  return open.map((hold) => ({ holdId: hold.id, paymentId: hold.toValue }));
}

/**
 * Applies every open case's active hold that reaches this payment's earnings, one
 * on a member's own payment beside it included; run after new earnings are
 * written so they start frozen like their siblings.
 */
export async function applyCaseHoldsToNewEarnings(
  tx: Tx,
  payment: {
    id: string;
    appointmentId: string | null;
    organizationId?: string | null;
  },
): Promise<void> {
  // Only a booking an organisation pays for has a payment of its member's beside it.
  const beside = payment.organizationId
    ? await tx.payment.findMany({
        where: { parentPaymentId: payment.id },
        select: { id: true },
      })
    : [];
  const paymentIds = [payment.id, ...beside.map((p) => p.id)];
  const cases = await tx.supportCase.findMany({
    where: {
      deletedAt: null,
      status: { notIn: ["RESOLVED", "CLOSED"] },
      OR: [
        ...(payment.appointmentId
          ? [{ appointmentId: payment.appointmentId }]
          : []),
        {
          subjects: {
            some: { subjectType: "PAYMENT", subjectId: { in: paymentIds } },
          },
        },
      ],
    },
    select: { id: true },
  });
  if (cases.length === 0) return;
  const open = activeHolds(
    await caseHoldEvents(
      tx,
      cases.map((c) => c.id),
      paymentIds,
    ),
  );
  for (const hold of open) {
    await placeCaseHold(tx, hold.caseId, payment.id, hold.note);
  }
}
