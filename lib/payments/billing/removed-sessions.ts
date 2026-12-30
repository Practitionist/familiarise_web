/**
 * Sessions of a closed mentorship past the organisation's limit that were never held. All that was charged for them
 * goes back to whoever was charged: the organisation, or its member.
 */
import type { Prisma } from "@prisma/client";

import { reverseBookingUtilization } from "@/lib/api/organizations/program-helpers";
import { mentorshipSessionPrice } from "@/lib/booking/allocation/commit/mentorship-cap";
import { LIVE_MENTORSHIP_STATUSES } from "@/lib/booking/transitions";
import { NEVER_HELD_KEY_PREFIX } from "@/lib/payments/billing/overage-base-carve";
import {
  chargeOnBooking,
  type OrgCharge,
  orgChargesOf,
  warnChargesStillBilled,
} from "@/lib/payments/billing/overage-accrual-void";
import {
  type RemovedPart,
  returnMemberCharge,
} from "@/lib/payments/billing/member-charge-return";
import {
  readMeteredBooking,
  unheldSessionsOf,
} from "@/lib/payments/billing/kept-sessions";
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
  chargeStatus: true,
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
 * What a closed plan does with its sessions that were never held, once its refund has returned its share: they leave
 * the sponsor organisation's limit, and whoever was charged for one past it gets that charge back. A session
 * cancelled too late for a full refund keeps both, and so does one that waits for its verdict until that verdict's
 * own refund calls this again. They are no longer counted on the booking after it, so nothing is given back twice.
 */
export async function settleUnheldSessions(
  tx: Tx,
  appointmentId: string,
): Promise<void> {
  const booking = await readMeteredBooking(tx, { appointmentId });
  const plan = booking?.payment.appointment?.mentorship;
  if (
    !booking ||
    !plan ||
    LIVE_MENTORSHIP_STATUSES.includes(plan.status) ||
    booking.payment.refundOwedKey
  ) {
    return;
  }
  const { unheld, cancelledLate } = await unheldSessionsOf(tx, booking);
  const removed = unheld.length - cancelledLate;
  if (removed <= 0) return;
  const gone = new Set(unheld.slice(0, removed));
  const left = booking.appointmentIds.filter((id) => !gone.has(id));
  await tx.bookingUtilization.update({
    where: { id: booking.id },
    data: { appointmentIds: left },
  });
  const paymentId = booking.payment.id;
  await creditRemovedSessions(tx, {
    bookingPaymentId: paymentId,
    bookingUtilizationId: booking.id,
    removed,
    sessionsLeft: left.length,
    sessionPricePaise: mentorshipSessionPrice(plan, booking.payment).unitPaise,
  });
  await reverseBookingUtilization(tx, {
    paymentId,
    reason: "Sessions never held before the plan closed",
    uses: removed,
    keptUses: left.length,
    orgChargesReturned: true,
  });
}

/**
 * Credits the organisation for `removed` sessions. They come off the sessions past the limit first, the newest batch
 * first, and a batch that keeps some of its extra sessions returns only the part of those removed.
 */
async function creditRemovedSessions(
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
      OR: [
        { chargeStatus: { not: "REVERSED" } },
        // One a member was refunded by hand still answers for its session.
        {
          overageBehavior: "CHARGE_MEMBER",
          chargeStatus: "REVERSED",
          chargeFailureReason: null,
          payment: { paymentStatus: "SUCCEEDED", refunds: { some: {} } },
        },
      ],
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
    if (charge.overageBehavior === "CHARGE_MEMBER") {
      const removed = await recordRemoval(
        tx,
        charge,
        removedPaise < pricePaise
          ? (paise) => prorate(paise, removedPaise, pricePaise)
          : null,
        true,
      );
      await returnMemberCharge(tx, plan.bookingPaymentId, charge, removed);
      continue;
    }
    const left = await returnPart(tx, plan, charge, {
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
  plan: { bookingPaymentId: string },
  charge: Charge,
  { removedPaise, pricePaise }: { removedPaise: number; pricePaise: number },
): Promise<{ paymentId: string; invoiceId: string; paise: number } | null> {
  const { bookingPaymentId } = plan;
  const whole = removedPaise >= pricePaise;
  const partOf = (paise: number) => prorate(paise, removedPaise, pricePaise);
  const ofBooking =
    charge.paymentId === null || charge.paymentId === bookingPaymentId;
  const owed: OrgCharge | null = ofBooking
    ? await chargeOnBooking(tx, bookingPaymentId, charge)
    : ((await orgChargesOf(tx, bookingPaymentId, { id: charge.id }))[0] ??
      null);
  const { overageEventId } = await recordRemoval(
    tx,
    charge,
    whole ? null : partOf,
    ofBooking,
  );
  if (!owed) return null;
  // The refunds returned a share of the whole charge; that counts towards the sessions never held.
  const chargedPaise =
    charge.marginalPaise - (owed.onBooking ? charge.basePaise : 0);
  const paise = whole
    ? owed.leftPaise
    : partOf(chargedPaise) - (chargedPaise - owed.leftPaise);
  if (paise <= 0) return null;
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
    { reason: "Session past the limit, never held before its plan closed" },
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
  /** Its charge has no payment of its own to name, or keeps it for what the member still pays. */
  unnamedPayment: boolean,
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
    const removal = { reversedAt: now, chargeFailureReason: SESSIONS_REMOVED };
    const moved =
      charge.chargeStatus === "REVERSED"
        ? (
            await tx.overageEvent.updateMany({
              where: { ...asRead, chargeFailureReason: null },
              data: removal,
            })
          ).count
        : await transitionOverage(tx, { id: charge.id }, "REVERSED", removal);
    if (moved !== 1) throw changed();
    const off = await tx.programAssignment.updateMany({
      where: { id: charge.programAssignmentId, overageCount: { gte: 1 } },
      data: { overageCount: { decrement: 1 } },
    });
    if (off.count !== 1) throw changed();
    return { ...charge, overageEventId: charge.id, whole: true };
  }
  const basePaise = partOf(charge.basePaise);
  const surchargePaise = partOf(charge.surchargePaise);
  const taxPaise = partOf(
    charge.marginalPaise - charge.basePaise - charge.surchargePaise,
  );
  const marginalPaise = basePaise + surchargePaise + taxPaise;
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
      batchKey: `${NEVER_HELD_KEY_PREFIX}${charge.id}:${charge.marginalPaise}`,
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
