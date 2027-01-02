/** What the bank took back of members' own payments for a booking, as a part of the booking's whole sale. */
import type { Prisma } from "@prisma/client";

import { GIVEN_BACK_KEY_PREFIX } from "@/lib/payments/billing/overage-base-carve";
import { CREDIT_BACK_PREFIX } from "@/lib/payments/billing/member-paid-record";
import { takenOffPaise } from "@/lib/payments/dispute-taken-twice";
import {
  REFUNDABLE_BALANCE_SELECT,
  RETURNED_REFUND_STATUSES,
  settledLossPaise,
} from "@/lib/payments/refundable-balance";
import { prorate } from "@/lib/payments/utils/money";
import type { Tx } from "@/lib/prisma";

const AMOUNTS = {
  id: true,
  basePaise: true,
  marginalPaise: true,
  batchKey: true,
  chargeStatus: true,
  settledAt: true,
  paymentId: true,
} satisfies Prisma.OverageEventSelect;
type Charge = Prisma.Result<
  Tx["overageEvent"],
  { select: typeof AMOUNTS },
  "findFirstOrThrow"
>;

const SIDE = {
  id: true,
  amountPaise: true,
  refundOwedKey: true,
  refundOwedPaise: true,
  refunds: {
    select: {
      id: true,
      amountPaise: true,
      status: true,
      purpose: true,
      dedupeKey: true,
      cascadedAt: true,
      deletedAt: true,
      metadata: true,
    },
  },
  disputes: {
    select: {
      ...REFUNDABLE_BALANCE_SELECT.disputes.select,
      id: true,
      decidedAt: true,
    },
  },
} satisfies Prisma.PaymentSelect;
type SidePayment = Prisma.Result<
  Tx["payment"],
  { select: typeof SIDE },
  "findFirstOrThrow"
>;

const sum = (amounts: readonly number[]) => amounts.reduce((a, b) => a + b, 0);

/** The parts of a charge given back: the events split off it, or all of it. */
const partsOf = (charge: Charge, all: readonly Charge[]) =>
  all.filter((e) =>
    e.batchKey?.startsWith(`${GIVEN_BACK_KEY_PREFIX}${charge.id}:`),
  );

/**
 * The paise of a member's payment the bank took beyond what their returned sessions already count: money that went back
 * once, by us or by the bank, is counted once.
 */
function lostBeyondReturns(
  side: SidePayment,
  charge: Charge,
  parts: readonly Charge[],
): number {
  const ours = side.refunds.filter((r) => r.purpose !== "GOODWILL");
  const refunded = takenOffPaise({ refunds: ours, disputes: [] });
  const lost = Math.min(
    sum(side.disputes.map(settledLossPaise)),
    Math.max(0, side.amountPaise - refunded),
  );
  if (lost <= 0) return 0;
  const isShareBack = (key: string | null) =>
    !!key?.startsWith(CREDIT_BACK_PREFIX);
  const sent = ours.filter(
    (r) => isShareBack(r.dedupeKey) && RETURNED_REFUND_STATUSES.has(r.status),
  );
  const waits =
    isShareBack(side.refundOwedKey) &&
    !sent.some((r) => r.dedupeKey === side.refundOwedKey)
      ? Number(side.refundOwedPaise ?? 0)
      : 0;
  // A part taken off before they paid was never in this payment.
  const given = charge.chargeStatus === "REVERSED" ? [charge, ...parts] : parts;
  const returned = sum(
    given.filter((e) => e.settledAt).map((e) => e.marginalPaise),
  );
  const back = Math.min(
    side.amountPaise,
    lost + sum(sent.map((r) => r.amountPaise)) + waits,
  );
  return Math.max(0, back - returned);
}

/** A loss as a part of the sale its shares are measured on. */
export interface MemberLoss {
  /** The price of all that was sold, whoever paid. */
  salePaise: number;
  /** What of it the bank took from members. */
  lostPaise: number;
  /** What members' payments brought in of that: a mentorship's without the GST, which its organisation was billed. */
  basePaise: number;
}

/**
 * Null where no member's payment was lost. `sale` is how the caller measures the booking, with the GST no member's charge
 * carries; absent, the booking's payment and what its members pay beside it are the whole sale.
 */
export async function memberLossOf(
  tx: Tx,
  payment: { id: string; amountPaise: number; organizationId: string | null },
  sale: { salePaise: number; taxPaise: number } | null,
  exceptDisputeRowId?: string,
): Promise<MemberLoss | null> {
  // Only a booking an organisation pays for has a payment of its member's beside it.
  if (!payment.organizationId) return null;
  const sides = await tx.payment.findMany({
    relationLoadStrategy: "join",
    where: {
      parentPaymentId: payment.id,
      disputes: {
        some: {
          status: { in: ["LOST", "CHARGE_REFUNDED", "CLOSED"] },
          ...(exceptDisputeRowId && { id: { not: exceptDisputeRowId } }),
        },
      },
    },
    select: SIDE,
  });
  if (sides.length === 0) return null;
  const charges = await tx.overageEvent.findMany({
    where: {
      overageBehavior: "CHARGE_MEMBER",
      bookingUtilization: { paymentId: payment.id },
    },
    select: AMOUNTS,
  });
  let basePaise = 0;
  for (const side of sides) {
    const charge = charges.find((e) => e.paymentId === side.id);
    // Of a charge given back all but a paisa, nothing may be left to measure.
    if (!charge || side.amountPaise <= 0 || charge.marginalPaise <= 0) continue;
    const disputes = side.disputes.filter((d) => d.id !== exceptDisputeRowId);
    const lost = lostBeyondReturns(
      { ...side, disputes },
      charge,
      partsOf(charge, charges),
    );
    basePaise += prorate(charge.basePaise, lost, charge.marginalPaise);
  }
  if (basePaise <= 0) return null;
  const beside = sum(
    charges.filter((e) => e.chargeStatus !== "FAILED").map((e) => e.basePaise),
  );
  const salePaise = sale?.salePaise ?? payment.amountPaise + beside;
  const taxPaise = sale?.taxPaise ?? 0;
  return {
    salePaise,
    basePaise,
    lostPaise: Math.min(
      salePaise,
      prorate(salePaise, basePaise, Math.max(1, salePaise - taxPaise)),
    ),
  };
}
