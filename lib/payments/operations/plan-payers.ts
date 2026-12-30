/**
 * What each payer of a mentorship gets back for the sessions it returns. A session is worth its share of the whole
 * price with GST, whoever paid: the organisation pays it all, but for the part of a session past its limit that its
 * member pays. The sessions returned come off those extra ones first.
 */
import { z } from "zod";

import { prorate } from "@/lib/payments/utils/money";

const paise = z.number().int().nonnegative();
/** Amounts that go back together, each floored alone: what already went back, and what is left. */
const partSchema = z.object({
  returned: paise,
  left: z.array(paise),
});
const extraChargeSchema = z.object({
  /** Each extra session it covers: its part of the price they cost past the limit, or of the surcharge where that is all it charges. */
  slots: z.array(paise),
  /** How much of that has gone back already, to the paisa. */
  returnedPaise: paise,
  /** The part of the booking's own price that its member pays, or the organisation on another line. */
  offBooking: partSchema,
  /** What the organisation pays for it on top of the price, on the booking itself. */
  onTop: partSchema,
  /** What the member paid by card for it, and what of that they can still get back. */
  memberPaid: partSchema.extend({ refundablePaise: paise }).nullable(),
  /** What the member was asked for it and has not paid. */
  memberUnpaid: partSchema.nullable(),
});
export type ExtraCharge = z.infer<typeof extraChargeSchema>;

/** The payers of a mentorship with extra sessions; absent on every other booking, where one payer pays it all. */
export const planPayersSchema = z.object({
  /** The price of every session sold, with GST, whoever pays it. */
  salePaise: paise,
  /** The sessions counted in the organisation's limit that were not held, and how many of them are owed in full. */
  unheld: z.number().int().nonnegative(),
  owedInFull: z.number().int().nonnegative(),
  /** In the order their sessions come off. */
  charges: z.array(extraChargeSchema),
});
export type PlanPayers = z.infer<typeof planPayersSchema>;

export interface PayersShare {
  /** What to add to the sessions' price for the booking's own payer: its extra charges, less what others paid. */
  adjustPaise: number;
  /** The part of that which has gone back already. */
  settledPaise: number;
  /** What now goes back to the member's card, and what they are no longer asked. */
  memberPaise: number;
  memberCancelledPaise: number;
  /** {@link memberPaise} charge by charge. */
  memberParts: number[];
  /** How much of each charge's price is returned in all. */
  targets: number[];
}

const partAt = (
  part: z.infer<typeof partSchema>,
  charge: ExtraCharge,
  target: number,
): { all: number; now: number } => {
  const { slots, returnedPaise } = charge;
  if (target <= returnedPaise) {
    const all =
      returnedPaise > 0 ? prorate(part.returned, target, returnedPaise) : 0;
    return { all, now: 0 };
  }
  const leftPrice = slots.reduce((a, b) => a + b, 0) - returnedPaise;
  const now = part.left.reduce(
    (sum, amount) => sum + prorate(amount, target - returnedPaise, leftPrice),
    0,
  );
  return { all: part.returned + now, now };
};

/** What the payers get back once sessions are returned, each at its share in basis points, the fullest first. */
export function payersShare(
  charges: readonly ExtraCharge[],
  returnedBps: readonly number[],
): PayersShare {
  const share: PayersShare = {
    adjustPaise: 0,
    settledPaise: 0,
    memberPaise: 0,
    memberCancelledPaise: 0,
    memberParts: [],
    targets: [],
  };
  let next = 0;
  for (const charge of charges) {
    const target = charge.slots.reduce((sum, price) => {
      const bps = returnedBps[next] ?? 0;
      next += 1;
      return sum + prorate(price, bps, 10_000);
    }, 0);
    share.targets.push(target);
    share.adjustPaise +=
      partAt(charge.onTop, charge, target).all -
      partAt(charge.offBooking, charge, target).all;
    share.settledPaise += charge.onTop.returned - charge.offBooking.returned;
    let memberPaise = 0;
    if (charge.memberPaid) {
      const { refundablePaise, left } = charge.memberPaid;
      const { now } = partAt(charge.memberPaid, charge, target);
      const chargedPaise = left.reduce((a, b) => a + b, 0);
      // A refund made by hand counts, so what stays with us is what the sessions still charged cost.
      memberPaise = Math.max(
        0,
        Math.min(now, refundablePaise - (chargedPaise - now)),
      );
    }
    share.memberParts.push(memberPaise);
    share.memberPaise += memberPaise;
    if (charge.memberUnpaid) {
      share.memberCancelledPaise += partAt(
        charge.memberUnpaid,
        charge,
        target,
      ).now;
    }
  }
  return share;
}

/** `full` sessions returned whole, then those cancelled too late, the fullest first. */
export const returnedShares = (
  full: number,
  lateBps: readonly number[],
): number[] => [
  ...Array.from({ length: Math.max(0, full) }, () => 10_000),
  ...[...lateBps].sort((a, b) => b - a),
];
