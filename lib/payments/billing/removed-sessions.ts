/**
 * Mentorship sessions past the organisation's limit that left the plan with nothing in their place, and were never
 * held. What the organisation was charged for them goes back to it; a charge the member pays is left as it is.
 */
import { OverageChargeStatus, type Prisma } from "@prisma/client";

import {
  chargeOnBooking,
  type OrgCharge,
  orgChargesOf,
  warnChargesStillBilled,
} from "@/lib/payments/billing/overage-accrual-void";
import {
  SESSIONS_REMOVED,
  transitionOverage,
} from "@/lib/payments/billing/overage-transitions";
import { takeOffOrgCharge } from "@/lib/payments/operations/refund";
import { prorate } from "@/lib/payments/utils/money";
import type { Tx } from "@/lib/prisma";

const chargeSelect = {
  id: true,
  programAssignmentId: true,
  bookingUtilizationId: true,
  batchKey: true,
  overageBehavior: true,
  basePaise: true,
  surchargePaise: true,
  marginalPaise: true,
  paymentId: true,
  invoiceLineItemId: true,
  settledAt: true,
  programAssignment: {
    select: {
      program: {
        select: {
          licensedSeatConfig: {
            select: {
              priceCapPerEngagementPaise: true,
              overageSurchargeBps: true,
            },
          },
          creditPoolConfig: {
            select: {
              priceCapPerEngagementPaise: true,
              overageSurchargeBps: true,
            },
          },
        },
      },
    },
  },
} satisfies Prisma.OverageEventSelect;
type Charge = Prisma.Result<
  Tx["overageEvent"],
  { select: typeof chargeSelect },
  "findFirstOrThrow"
>;

/** What one session costs past this charge's limit, and what each session costs past it whatever the limit holds. */
function pricesPastLimit(
  { programAssignment: { program } }: Charge,
  sessionPricePaise: number,
): { sessionPaise: number; alwaysPaise: number; surchargeBps: number } {
  const pool = program.creditPoolConfig;
  const terms = pool ?? program.licensedSeatConfig;
  const priceCap = terms?.priceCapPerEngagementPaise ?? null;
  const cappedPaise =
    priceCap === null
      ? sessionPricePaise
      : Math.min(sessionPricePaise, Number(priceCap));
  return {
    sessionPaise: pool ? sessionPricePaise : cappedPaise,
    // A pool covers a session up to its price limit, so the rest of each session is past it.
    alwaysPaise: pool ? sessionPricePaise - cappedPaise : 0,
    surchargeBps: terms?.overageSurchargeBps ?? 0,
  };
}

/** The price behind a charge: its own, or what its surcharge was worked out on when the booking was billed before it. */
async function priceBehind(
  tx: Tx,
  charge: Charge,
  { sessionPaise, surchargeBps }: ReturnType<typeof pricesPastLimit>,
): Promise<number> {
  if (charge.basePaise > 0) return charge.basePaise;
  if (charge.surchargePaise > 0 && surchargeBps > 0) {
    return Math.ceil((charge.surchargePaise * 10_000) / surchargeBps);
  }
  const batch = charge.batchKey
    ? await tx.usageLedgerEntry.findUnique({
        where: { id: charge.batchKey },
        select: { engagementsConsumed: true },
      })
    : null;
  return Math.max(1, (batch?.engagementsConsumed ?? 1) * sessionPaise);
}

/**
 * Credits the organisation for `removed` sessions. They come off the sessions past the limit first, the newest batch
 * first, and a batch that keeps some of its extra sessions returns only the part of those removed.
 */
export async function creditRemovedSessions(
  tx: Tx,
  plan: {
    bookingPaymentId: string;
    bookingUtilizationId: string;
    removed: number;
    sessionsLeft: number;
    sessionPricePaise: number;
  },
): Promise<void> {
  const charges = await tx.overageEvent.findMany({
    where: {
      bookingUtilizationId: plan.bookingUtilizationId,
      chargeStatus: { not: OverageChargeStatus.REVERSED },
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: chargeSelect,
  });
  const priced = [];
  for (const charge of charges) {
    const prices = pricesPastLimit(charge, plan.sessionPricePaise);
    const pricePaise = await priceBehind(tx, charge, prices);
    priced.push({ charge, ...prices, pricePaise });
  }
  let toRemove = plan.removed;
  let removablePaise =
    priced.reduce((sum, { pricePaise }) => sum + pricePaise, 0) -
    plan.sessionsLeft * (priced[0]?.alwaysPaise ?? 0);
  const stillBilled: Parameters<typeof warnChargesStillBilled>[2] = [];
  for (const { charge, pricePaise, sessionPaise } of priced) {
    const removedPaise = Math.min(
      pricePaise,
      toRemove * sessionPaise,
      Math.max(0, removablePaise),
    );
    if (removedPaise <= 0) break;
    toRemove -= Math.ceil(removedPaise / sessionPaise);
    removablePaise -= removedPaise;
    // What becomes of a charge the member pays when its session is removed is not decided: it stays.
    if (charge.overageBehavior !== "CHARGE_ORG") continue;
    const left = await returnPart(tx, plan.bookingPaymentId, charge, {
      removedPaise,
      pricePaise,
    });
    if (left) stillBilled.push(left);
  }
  await warnChargesStillBilled(tx, plan.bookingPaymentId, stillBilled);
}

/** Returns one charge's part and records it on its event. Answers what an issued invoice still bills of that part. */
async function returnPart(
  tx: Tx,
  bookingPaymentId: string,
  charge: Charge,
  { removedPaise, pricePaise }: { removedPaise: number; pricePaise: number },
): Promise<{ paymentId: string; invoiceId: string; paise: number } | null> {
  const partOf = (paise: number) => prorate(paise, removedPaise, pricePaise);
  const ofBooking =
    charge.paymentId === null || charge.paymentId === bookingPaymentId;
  const owed: OrgCharge | null = ofBooking
    ? await chargeOnBooking(tx, bookingPaymentId, charge)
    : ((await orgChargesOf(tx, bookingPaymentId, { id: charge.id }))[0] ??
      null);
  const overageEventId = await recordRemoval(
    tx,
    charge,
    removedPaise < pricePaise ? partOf : null,
    ofBooking,
  );
  const paise = owed ? partOf(owed.leftPaise) : 0;
  if (!owed || paise <= 0) return null;
  const { offPaise, covered } = await takeOffOrgCharge(
    tx,
    {
      ...owed,
      overageEventId,
      ...(owed.onBooking && {
        onBooking: {
          ...owed.onBooking,
          basePaise: partOf(owed.onBooking.basePaise),
        },
      }),
    },
    paise,
    { reason: "Session past the limit, removed from its plan and never held" },
  );
  return owed.issuedInvoiceId && !covered && offPaise < paise
    ? {
        paymentId: owed.paymentId,
        invoiceId: owed.issuedInvoiceId,
        paise: paise - offPaise,
      }
    : null;
}

/**
 * The event of the removed part, which its credit note names: the charge itself when nothing of it is left, else a
 * reversed event split off it, so what stays on the charge is what the sessions still past the limit cost.
 */
async function recordRemoval(
  tx: Tx,
  charge: Charge,
  partOf: ((paise: number) => number) | null,
  ofBooking: boolean,
): Promise<string> {
  const now = new Date();
  if (!partOf) {
    const reversed = await transitionOverage(
      tx,
      { id: charge.id },
      "REVERSED",
      {
        reversedAt: now,
        chargeFailureReason: SESSIONS_REMOVED,
      },
    );
    const counted = await tx.programAssignment.updateMany({
      where: { id: charge.programAssignmentId, overageCount: { gte: 1 } },
      data: { overageCount: { decrement: 1 } },
    });
    if (reversed !== 1 || counted.count !== 1) {
      throw new Error(`Overage ${charge.id} changed while its session left`);
    }
    return charge.id;
  }
  const basePaise = partOf(charge.basePaise);
  const surchargePaise = partOf(charge.surchargePaise);
  const taxPaise = partOf(
    charge.marginalPaise - charge.basePaise - charge.surchargePaise,
  );
  const marginalPaise = basePaise + surchargePaise + taxPaise;
  const { count } = await tx.overageEvent.updateMany({
    where: {
      id: charge.id,
      marginalPaise: charge.marginalPaise,
      chargeStatus: { not: OverageChargeStatus.REVERSED },
    },
    data: {
      basePaise: { decrement: basePaise },
      surchargePaise: { decrement: surchargePaise },
      marginalPaise: { decrement: marginalPaise },
    },
  });
  if (count !== 1) {
    throw new Error(`Overage ${charge.id} changed while its session left`);
  }
  const split = await tx.overageEvent.create({
    data: {
      programAssignmentId: charge.programAssignmentId,
      bookingUtilizationId: charge.bookingUtilizationId,
      batchKey: `removed:${charge.id}:${charge.marginalPaise}`,
      overageBehavior: charge.overageBehavior,
      basePaise,
      surchargePaise,
      marginalPaise,
      chargeStatus: "REVERSED",
      paymentId: ofBooking ? null : charge.paymentId,
      invoiceLineItemId: charge.invoiceLineItemId,
      settledAt: charge.settledAt,
      reversedAt: now,
    },
    select: { id: true },
  });
  return split.id;
}
