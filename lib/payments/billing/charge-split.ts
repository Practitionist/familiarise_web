/** The part of an extra charge that is given back, on an event of its own, so what stays charged is what is still owed. */
import type { Prisma } from "@prisma/client";

import { GIVEN_BACK_KEY_PREFIX } from "@/lib/payments/billing/overage-base-carve";
import {
  SESSIONS_REMOVED,
  transitionOverage,
  WAIVED_REASONS,
} from "@/lib/payments/billing/overage-transitions";
import { prorate } from "@/lib/payments/utils/money";
import type { Tx } from "@/lib/prisma";

export const splitChargeSelect = {
  id: true,
  programAssignmentId: true,
  bookingUtilizationId: true,
  overageBehavior: true,
  basePaise: true,
  surchargePaise: true,
  marginalPaise: true,
  paymentId: true,
  invoiceLineItemId: true,
  settledAt: true,
  chargeStatus: true,
} satisfies Prisma.OverageEventSelect;
export type SplitCharge = Prisma.Result<
  Tx["overageEvent"],
  { select: typeof splitChargeSelect },
  "findFirstOrThrow"
>;

/** The part of a charge given back; `overageEventId` is the reversed event that records it. */
export interface RemovedPart {
  overageEventId: string;
  whole: boolean;
  basePaise: number;
  surchargePaise: number;
  marginalPaise: number;
}

type Amounts = Pick<
  RemovedPart,
  "basePaise" | "surchargePaise" | "marginalPaise"
>;
function sharesOf(charge: Amounts, partOf: (paise: number) => number): Amounts {
  const basePaise = partOf(charge.basePaise);
  const surchargePaise = partOf(charge.surchargePaise);
  const taxPaise = partOf(
    charge.marginalPaise - charge.basePaise - charge.surchargePaise,
  );
  return {
    basePaise,
    surchargePaise,
    marginalPaise: basePaise + surchargePaise + taxPaise,
  };
}
/** `paise` of the charge in all, to the paisa. */
function amountOf(charge: Amounts, paise: number): Amounts {
  const upTo = (amount: number) => prorate(amount, paise, charge.marginalPaise);
  const basePaise = upTo(charge.basePaise);
  return {
    basePaise,
    surchargePaise: upTo(charge.basePaise + charge.surchargePaise) - basePaise,
    marginalPaise: paise,
  };
}

/**
 * The event of the removed part, which its credit note names: the charge itself when nothing of it is left, else a
 * reversed event split off it, so what stays on the charge is what the sessions still past the limit cost.
 */
export async function splitCharge(
  tx: Tx,
  charge: SplitCharge,
  /** Null is all of it; a share is taken of each amount it is made of, and an amount of money divides over them. */
  partOf: ((paise: number) => number) | { paise: number } | null,
  /** Its charge has no payment of its own to name, or keeps it for what the member still pays. */
  unnamedPayment: boolean,
  /** Why all of it is given back, one of `OFF_THE_COUNT`. */
  reason: string = SESSIONS_REMOVED,
): Promise<RemovedPart> {
  const now = new Date();
  const asRead = {
    id: charge.id,
    marginalPaise: charge.marginalPaise,
    chargeStatus: charge.chargeStatus,
  };
  const changed = () =>
    new Error(`Overage ${charge.id} changed while its sessions were credited`);
  if (!partOf) {
    const removal = { reversedAt: now, chargeFailureReason: reason };
    const moved =
      charge.chargeStatus === "REVERSED"
        ? (
            await tx.overageEvent.updateMany({
              where: {
                ...asRead,
                OR: [
                  { chargeFailureReason: null },
                  { chargeFailureReason: { in: WAIVED_REASONS } },
                ],
              },
              data: removal,
            })
          ).count
        : await transitionOverage(
            tx,
            { id: charge.id, marginalPaise: charge.marginalPaise },
            "REVERSED",
            removal,
            // Only as it was read: one paid since owes its member the money.
            { fromIn: [charge.chargeStatus] },
          );
    if (moved !== 1) throw changed();
    const off = await tx.programAssignment.updateMany({
      where: { id: charge.programAssignmentId, overageCount: { gte: 1 } },
      data: { overageCount: { decrement: 1 } },
    });
    if (off.count !== 1) throw changed();
    return { ...charge, overageEventId: charge.id, whole: true };
  }
  const { basePaise, surchargePaise, marginalPaise } =
    typeof partOf === "function"
      ? sharesOf(charge, partOf)
      : amountOf(charge, partOf.paise);
  const { count } = await tx.overageEvent.updateMany({
    where: asRead,
    data: {
      basePaise: { decrement: basePaise },
      surchargePaise: { decrement: surchargePaise },
      marginalPaise: { decrement: marginalPaise },
    },
  });
  if (count !== 1) throw changed();
  const split = await tx.overageEvent.create({
    data: {
      programAssignmentId: charge.programAssignmentId,
      bookingUtilizationId: charge.bookingUtilizationId,
      batchKey: `${GIVEN_BACK_KEY_PREFIX}${charge.id}:${charge.marginalPaise}`,
      overageBehavior: charge.overageBehavior,
      basePaise,
      surchargePaise,
      marginalPaise,
      chargeStatus: "REVERSED",
      paymentId: unnamedPayment ? null : charge.paymentId,
      invoiceLineItemId: charge.invoiceLineItemId,
      settledAt: charge.settledAt,
      reversedAt: now,
    },
    select: { id: true },
  });
  return {
    overageEventId: split.id,
    whole: false,
    basePaise,
    surchargePaise,
    marginalPaise,
  };
}
