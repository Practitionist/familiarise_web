/**
 * Sessions of a closed mentorship past the organisation's limit that were never held. All the organisation was charged
 * for them goes back to it; a charge the member pays is left as it is.
 */
import type { Prisma } from "@prisma/client";

import { mentorshipSessionPrice } from "@/lib/booking/allocation/commit/mentorship-cap";
import { sessionsCancelledLate } from "@/lib/booking/late-outage";
import { isSettleableVoidVerdict } from "@/lib/booking/misses";
import { LIVE_MENTORSHIP_STATUSES } from "@/lib/booking/transitions";
import {
  chargeOnBooking,
  NEVER_HELD_KEY_PREFIX,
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

const closedPlanSelect = {
  id: true,
  appointmentIds: true,
  reversedAt: true,
  payment: {
    select: {
      id: true,
      amountPaise: true,
      originalAmountPaise: true,
      refundOwedKey: true,
      appointment: {
        select: {
          mentorship: {
            select: {
              status: true,
              sessionsTotal: true,
              mentorshipPlan: {
                select: { totalSessions: true, pricePaise: true },
              },
            },
          },
          occurrences: {
            select: {
              id: true,
              deletedAt: true,
              completionStatus: true,
              voidedAt: true,
              seatsSettledAt: true,
              outcome: true,
              outcomeConfirmedAt: true,
            },
          },
        },
      },
    },
  },
} satisfies Prisma.BookingUtilizationSelect;
type ClosedPlan = Prisma.Result<
  Tx["bookingUtilization"],
  { select: typeof closedPlanSelect },
  "findFirstOrThrow"
>;

/** Held, or still waiting for the verdict that says whether it was. */
const heldOrUndecided = (
  session: NonNullable<
    ClosedPlan["payment"]["appointment"]
  >["occurrences"][number],
): boolean =>
  session.deletedAt === null &&
  (["COMPLETED", "UNVERIFIED", "SCHEDULED"].includes(
    session.completionStatus,
  ) ||
    (session.completionStatus === "VOIDED" &&
      session.seatsSettledAt === null &&
      !isSettleableVoidVerdict(session)));

/**
 * Once a plan is closed and its refund has returned its share, the organisation gets back the rest of what it was
 * charged for the sessions past its limit that were never held. A session cancelled too late for a full refund keeps
 * its charge, and so does one that waits for its verdict until that verdict's own refund calls this again.
 * The sessions credited are no longer counted on the booking, so nothing is credited twice.
 */
export async function creditUnheldSessions(
  tx: Tx,
  appointmentId: string,
): Promise<void> {
  const metered = await tx.bookingUtilization.findFirst({
    relationLoadStrategy: "join",
    where: {
      payment: { appointmentId },
      overageEvents: { some: { overageBehavior: "CHARGE_ORG" } },
    },
    select: closedPlanSelect,
  });
  const plan = metered?.payment.appointment?.mentorship;
  if (
    !metered ||
    !plan ||
    LIVE_MENTORSHIP_STATUSES.includes(plan.status) ||
    metered.payment.refundOwedKey
  ) {
    return;
  }
  const sessions = metered.payment.appointment?.occurrences ?? [];
  const kept = new Set(sessions.filter(heldOrUndecided).map((o) => o.id));
  const unheld = metered.appointmentIds.filter((id) => !kept.has(id));
  const removed =
    unheld.length -
    (plan.status === "CANCELLED"
      ? await sessionsCancelledLate(tx, appointmentId, sessions)
      : 0);
  if (removed <= 0) return;
  const credited = new Set(unheld.slice(0, removed));
  const left = metered.appointmentIds.filter((id) => !credited.has(id));
  await tx.bookingUtilization.update({
    where: { id: metered.id },
    data: { appointmentIds: left },
  });
  await creditRemovedSessions(tx, {
    bookingPaymentId: metered.payment.id,
    bookingUtilizationId: metered.id,
    removed,
    sessionsLeft: left.length,
    sessionPricePaise: mentorshipSessionPrice(plan, metered.payment).unitPaise,
    counted: metered.reversedAt === null,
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
    /** Its charges still count on the programme's seat: a refund has not returned its last use. */
    counted: boolean;
  },
): Promise<void> {
  const charges = await tx.overageEvent.findMany({
    where: {
      bookingUtilizationId: plan.bookingUtilizationId,
      // One the plan's refund reversed with its last use has no date, and may still be owed in part.
      OR: [{ chargeStatus: { not: "REVERSED" } }, { reversedAt: null }],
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
    // A charge the member pays stays as it is, and answers for its own removed session.
    if (charge.overageBehavior !== "CHARGE_ORG") continue;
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
  plan: { bookingPaymentId: string; counted: boolean },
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
  const overageEventId = await recordRemoval(
    tx,
    charge,
    whole ? null : partOf,
    { ofBooking, counted: plan.counted },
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
  { ofBooking, counted }: { ofBooking: boolean; counted: boolean },
): Promise<string> {
  const now = new Date();
  const asRead = {
    id: charge.id,
    marginalPaise: charge.marginalPaise,
    chargeStatus: charge.chargeStatus,
  };
  const changed = () =>
    new Error(`Overage ${charge.id} changed while its sessions were credited`);
  if (!partOf) {
    const moved =
      charge.chargeStatus === "REVERSED"
        ? await tx.overageEvent
            .updateMany({
              where: { ...asRead, reversedAt: null },
              data: { reversedAt: now },
            })
            .then(({ count }) => count)
        : await transitionOverage(tx, { id: charge.id }, "REVERSED", {
            reversedAt: now,
            chargeFailureReason: SESSIONS_REMOVED,
          });
    if (moved !== 1) throw changed();
    if (!counted) return charge.id;
    const off = await tx.programAssignment.updateMany({
      where: { id: charge.programAssignmentId, overageCount: { gte: 1 } },
      data: { overageCount: { decrement: 1 } },
    });
    if (off.count !== 1) throw changed();
    return charge.id;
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
      paymentId: ofBooking ? null : charge.paymentId,
      invoiceLineItemId: charge.invoiceLineItemId,
      settledAt: charge.settledAt,
      reversedAt: now,
    },
    select: { id: true },
  });
  return split.id;
}
