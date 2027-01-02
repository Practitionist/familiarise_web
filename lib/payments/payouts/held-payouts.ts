import type { Prisma } from "@prisma/client";
import prisma from "@/lib/prisma";
import { payoutsAwaitingAnswer } from "./person-answer-gate";
import {
  DISPUTE_GATED_PAYMENT_WHERE,
  MEMBER_OVERAGE_GATED_PAYMENT_WHERE,
  REFUND_GATED_PAYMENT_WHERE,
} from "./shared-lifecycle";

export type MoneyHold = "DISPUTE" | "REFUND" | "MEMBER_OVERAGE";

/** In the order the send gate asks, so a payout held twice is reported under the same reason as there. */
const GATES: ReadonlyArray<[MoneyHold, Prisma.PaymentWhereInput]> = [
  ["DISPUTE", DISPUTE_GATED_PAYMENT_WHERE],
  ["REFUND", REFUND_GATED_PAYMENT_WHERE],
  ["MEMBER_OVERAGE", MEMBER_OVERAGE_GATED_PAYMENT_WHERE],
];

/**
 * Which of these payouts the send gate would hold for money owed on a payment, read before a run adds up what it can
 * send. A plan only: the gate reads again at each claim.
 */
export async function moneyHeldPayouts(
  rail: "expert" | "org",
  payoutIds: readonly string[],
): Promise<ReadonlyMap<string, MoneyHold>> {
  const held = new Map<string, MoneyHold>();
  const note = (ids: Iterable<string>, hold: MoneyHold) => {
    for (const id of ids) if (!held.has(id)) held.set(id, hold);
  };
  if (payoutIds.length === 0) return held;
  for (const [hold, payment] of GATES) {
    const where = {
      id: { in: [...payoutIds] },
      earnings: { some: { payment } },
    };
    const rows =
      rail === "expert"
        ? await prisma.expertPayout.findMany({ where, select: { id: true } })
        : await prisma.organizationPayout.findMany({
            where,
            select: { id: true },
          });
    note(
      rows.map((r) => r.id),
      hold,
    );
    // The gate's refund question also covers one a person has still to answer.
    if (hold === "REFUND") {
      note(await payoutsAwaitingAnswer(prisma, rail, payoutIds), hold);
    }
  }
  return held;
}
