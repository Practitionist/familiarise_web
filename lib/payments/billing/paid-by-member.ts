/**
 * A booking its organisation paid nothing for, because its member paid the whole price past the limit. Its own payment
 * is ₹0, so a door that ends it sizes the refund on the session's price, read here, and one settlement
 * (`member-paid-refund.ts`) gives that share back. A payment above ₹0 is never one of these.
 */
import { goodwillPaise } from "@/lib/booking/plan-advances";
import type { OverageChargeStatus, Prisma, RefundStatus } from "@prisma/client";

import { refundedPartPaise } from "@/lib/payments/billing/overage-base-carve";
import type { MemberReturn } from "@/lib/payments/billing/plan-payers-read";
import { isFreeCreditIntent } from "@/lib/payments/funding-rail";
import {
  REFUNDABLE_BALANCE_SELECT,
  refundableBalancePaise,
  RETURNED_REFUND_STATUSES,
} from "@/lib/payments/refundable-balance";
import type { PrismaLike } from "@/lib/prisma";
import { pricedPaise } from "./member-paid-record";

/** One charge a member pays for a booking, as a share of it is taken. */
export interface MemberCharge {
  basePaise: number;
  surchargePaise: number;
  marginalPaise: number;
  /** Null while the member has not paid it. */
  paid: MemberMoney | null;
}
/** A paid charge's own payment. */
interface MemberMoney {
  paymentId: string;
  refundablePaise: number;
  /** Goodwill already given on it, which takes nothing off a share. */
  goodwillPaise: number;
}

/** What goes back to a member's card, by payment, and what they are no longer asked. */
export interface MemberPart {
  refundPaise: number;
  cancelledPaise: number;
  returns: MemberReturn[];
}

/** What a refund that takes a booking's balance from `beforePaise` to `afterPaise` gives its member back. Pure. */
export function memberPartOf(
  charges: readonly MemberCharge[],
  refund: { beforePaise: number; afterPaise: number },
): MemberPart {
  const part: MemberPart = { refundPaise: 0, cancelledPaise: 0, returns: [] };
  if (refund.afterPaise >= refund.beforePaise) return part;
  for (const { basePaise, surchargePaise, marginalPaise, paid } of charges) {
    const share = [
      basePaise,
      surchargePaise,
      marginalPaise - basePaise - surchargePaise,
    ].reduce((sum, paise) => sum + refundedPartPaise(paise, refund), 0);
    if (!paid) {
      part.cancelledPaise += share;
      continue;
    }
    const left =
      paid.refundablePaise + paid.goodwillPaise - (marginalPaise - share);
    const paise = Math.max(0, Math.min(share, left, paid.refundablePaise));
    part.refundPaise += paise;
    if (paise > 0) part.returns.push({ paymentId: paid.paymentId, paise });
  }
  return part;
}

export interface PaidByMember {
  /** The price with GST, all of it the member's to pay, and what of it no refund has given back. */
  pricePaise: number;
  leftPaise: number;
  /** What the member still pays, or paid and did not get back. */
  charges: MemberCharge[];
  /** The refunds of the booking so far, by row id and by key, in paise of the price. */
  returned: ReadonlyMap<string, number>;
  returnedPaise: number;
}

/** What giving back `pricePaise` more of its price sends the member. */
export const memberPartOfPrice = (by: PaidByMember, pricePaise: number) =>
  memberPartOf(by.charges, {
    beforePaise: by.leftPaise,
    afterPaise: Math.max(0, by.leftPaise - pricePaise),
  });

/** What a refund of `refundPaise` on a booking's payment is shown as: nothing of it where that payment is ₹0 and the member's part is all of it. */
export const shownRefundPaise = (
  payment: { paidByMember?: PaidByMember | null } | null,
  refundPaise: number,
): number => (payment?.paidByMember ? 0 : refundPaise);

/** A payment row whose own organisation paid nothing because its member pays past the limit. */
export const PAID_BY_MEMBER_WHERE = {
  bookingUtilization: {
    overageEvents: {
      some: { overageBehavior: "CHARGE_MEMBER", basePaise: { gt: 0 } },
    },
  },
} satisfies Prisma.PaymentWhereInput;

type Booking = {
  id: string;
  amountPaise: number | bigint;
  paymentIntent: string;
  refunds?: readonly object[];
};
/** A row {@link atSessionPrice} answers: `paidByMember` is set on those it priced. */
export type AtSessionPrice<P> = P & { paidByMember?: PaidByMember };

/** What of a member's own payment can still go back, and the goodwill on it. */
export const MEMBER_BALANCE_SELECT = {
  disputes: REFUNDABLE_BALANCE_SELECT.disputes,
  refunds: { select: { amountPaise: true, status: true, purpose: true } },
} satisfies Prisma.PaymentSelect;

/** The columns {@link memberCharge} reads. */
export const MEMBER_CHARGE_SELECT = {
  basePaise: true,
  surchargePaise: true,
  marginalPaise: true,
  chargeStatus: true,
  payment: {
    select: {
      id: true,
      amountPaise: true,
      refundOwedKey: true,
      refundOwedPaise: true,
      ...MEMBER_BALANCE_SELECT,
    },
  },
} satisfies Prisma.OverageEventSelect;
type ChargeRow = Omit<MemberCharge, "paid"> & {
  chargeStatus: OverageChargeStatus;
  payment:
    | ({
        id: string;
        amountPaise: number;
        refundOwedKey: string | null;
        refundOwedPaise: number | null;
        refunds: Parameters<typeof goodwillPaise>[0];
      } & Parameters<typeof refundableBalancePaise>[1])
    | null;
};

/** A charge row as a share of it is taken; a refund its payment still owes is not there to give back again. */
export function memberCharge(row: ChargeRow): MemberCharge {
  const { basePaise, surchargePaise, marginalPaise, payment } = row;
  const amounts = { basePaise, surchargePaise, marginalPaise };
  if (row.chargeStatus !== "CHARGED" || !payment) {
    return { ...amounts, paid: null };
  }
  const balance = refundableBalancePaise(payment.amountPaise, payment);
  const owed = payment.refundOwedKey
    ? Number(payment.refundOwedPaise ?? balance)
    : 0;
  return {
    ...amounts,
    paid: {
      paymentId: payment.id,
      refundablePaise: Math.max(0, balance - owed),
      goodwillPaise: goodwillPaise(payment.refunds),
    },
  };
}

/** Those of `payments` whose member pays the whole price; no other payment costs a read. */
export async function readPaidByMember(
  db: Pick<PrismaLike, "overageEvent" | "refund">,
  payments: readonly Booking[],
): Promise<ReadonlyMap<string, PaidByMember>> {
  const ids = payments
    .filter(
      (p) =>
        Number(p.amountPaise) === 0 && !isFreeCreditIntent(p.paymentIntent),
    )
    .map((p) => p.id);
  const found = new Map<string, PaidByMember>();
  if (ids.length === 0) return found;
  const charges = await db.overageEvent.findMany({
    relationLoadStrategy: "join",
    where: {
      overageBehavior: "CHARGE_MEMBER",
      basePaise: { gt: 0 },
      // A mentorship's sessions are each settled at who pays for them, whatever its own payment is.
      bookingUtilization: {
        paymentId: { in: ids },
        payment: { appointment: { mentorshipId: null } },
      },
    },
    select: {
      ...MEMBER_CHARGE_SELECT,
      bookingUtilization: { select: { paymentId: true } },
    },
  });
  if (charges.length === 0) return found;
  const refunds = await db.refund.findMany({
    where: { paymentId: { in: ids } },
    select: {
      id: true,
      paymentId: true,
      dedupeKey: true,
      status: true,
      metadata: true,
    },
  });
  for (const id of ids) {
    const own = charges.filter((c) => c.bookingUtilization.paymentId === id);
    if (own.length === 0) continue;
    const pricePaise = own.reduce((sum, c) => sum + c.basePaise, 0);
    const returned = new Map<string, number>();
    let returnedPaise = 0;
    for (const r of refunds) {
      if (r.paymentId !== id || !isReturned(r)) continue;
      const paise = pricedPaise(r.metadata);
      returnedPaise += paise;
      returned.set(r.id, paise);
      if (r.dedupeKey) returned.set(r.dedupeKey, paise);
    }
    found.set(id, {
      pricePaise,
      leftPaise: Math.max(0, pricePaise - returnedPaise),
      charges: own
        .filter((c) => c.chargeStatus !== "REVERSED")
        .map(memberCharge),
      returned,
      returnedPaise,
    });
  }
  return found;
}

const isReturned = (r: { status: RefundStatus }) =>
  RETURNED_REFUND_STATUSES.has(r.status);

/**
 * `payments` as a door that ends their booking sizes them: one its member paid for reads as the price, with its
 * refunds in paise of that price. Every other payment is answered as it is.
 */
export async function atSessionPrice<P extends Booking>(
  db: Pick<PrismaLike, "overageEvent" | "refund">,
  payments: readonly P[],
): Promise<AtSessionPrice<P>[]> {
  const priced = await readPaidByMember(db, payments);
  return payments.map((payment) => {
    const by = priced.get(payment.id);
    return by
      ? { ...payment, ...pricedRow(payment, by), paidByMember: by }
      : payment;
  });
}

/** The same for one payment that may be absent. */
export async function oneAtSessionPrice<P extends Booking>(
  db: Pick<PrismaLike, "overageEvent" | "refund">,
  payment: P | null,
): Promise<AtSessionPrice<P> | null> {
  return payment ? (await atSessionPrice(db, [payment]))[0] : null;
}

const pricedRow = (
  { refunds }: Pick<Booking, "refunds">,
  by: PaidByMember,
) => ({
  amountPaise: by.pricePaise,
  ...(refunds && { refunds: refundsAtPrice(refunds, by) }),
});

/** Refund rows with their amount in paise of the price. Rows read without their id, key or record carry the sum on the first. */
export function refundsAtPrice<R extends object>(
  refunds: readonly R[],
  by: PaidByMember,
): (R & { amountPaise: number })[] {
  return refunds.map((row, i) => {
    let paise = i === 0 ? by.returnedPaise : 0;
    if ("metadata" in row) paise = pricedPaise(row.metadata);
    else if ("id" in row) paise = by.returned.get(String(row.id)) ?? 0;
    else if ("dedupeKey" in row) {
      paise = by.returned.get(String(row.dedupeKey)) ?? 0;
    }
    return { ...row, amountPaise: paise };
  });
}

/**
 * A payment as a person refunds it by hand: on a booking its member paid whole, the money is the member's, so its amount,
 * refunds, disputes and rail are those of the member's own payment. `awaitsMember`: they have not paid it yet.
 */
export async function asPersonRefunds<P extends Booking>(
  db: Pick<PrismaLike, "overageEvent" | "refund" | "payment">,
  payment: P,
): Promise<P & { awaitsMember?: true }> {
  const by = (await readPaidByMember(db, [payment])).get(payment.id);
  if (!by) return payment;
  const paid = by.charges.find((charge) => charge.paid)?.paid;
  if (!paid) {
    return { ...payment, ...(by.charges.length > 0 && { awaitsMember: true }) };
  }
  const { refundOwedKey, refundOwedPaise, ...own } =
    await db.payment.findUniqueOrThrow({
      where: { id: paid.paymentId },
      select: {
        amountPaise: true,
        paymentIntent: true,
        refundOwedKey: true,
        refundOwedPaise: true,
        ...REFUNDABLE_BALANCE_SELECT,
      },
    });
  // One still owed on it is on its way back.
  const waiting = {
    amountPaise: Number(refundOwedPaise ?? own.amountPaise),
    status: "PENDING" as const,
  };
  return {
    ...payment,
    ...own,
    refunds: refundOwedKey ? [...own.refunds, waiting] : own.refunds,
  };
}
