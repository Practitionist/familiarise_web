/** A mentorship past its sponsor organisation's limit whose member is charged for the extra session: paid, not paid, or lapsed. */
import {
  cancelPlan,
  endPlan,
  EXTRA,
  type Live,
  scheduled,
} from "./harness-extra-session";
import { GET as chargesPage } from "../../../app/api/overage/route";
import {
  REFUNDABLE_BALANCE_SELECT,
  refundableBalancePaise,
} from "../../../lib/payments/refundable-balance";
import prisma from "../../../lib/prisma";
import { sessionUser } from "../booking/harness-session";
import { fail, pay, retry as retryAs } from "./harness-member-charge";

export const BASE = 300_000;

export type Funding = "LICENSE" | "INVOICE" | "WALLET";
export type Charge = Awaited<ReturnType<typeof withCharge>>;

/** The plan and its member's one charge, for the sessions past `cap`. */
export async function withCharge(plan: Live) {
  const { id: eventId, paymentId } = await prisma.overageEvent.findFirstOrThrow(
    {
      where: { bookingUtilization: { paymentId: plan.parentId } },
      orderBy: { createdAt: "asc" },
      select: { id: true, paymentId: true },
    },
  );
  return { ...plan, eventId, planId: plan.eventId, sideId: paymentId! };
}
export const booked = async (
  funding: Funding,
  options: Omit<Parameters<typeof scheduled>[1], "terms"> = {},
) =>
  withCharge(
    await scheduled(funding, {
      cap: 3,
      terms: { overageBehavior: "CHARGE_MEMBER" },
      ...options,
    }),
  );
/** `withCharge` names the charge `eventId`, so the harness gets the mentorship's back. */
export const planOf = (charge: Charge): Live => ({
  ...charge,
  eventId: charge.planId,
});

export const side = async ({ sideId }: Pick<Charge, "sideId">) => {
  const row = await prisma.payment.findUniqueOrThrow({
    where: { id: sideId },
    select: {
      amountPaise: true,
      paymentStatus: true,
      paymentIntent: true,
      ...REFUNDABLE_BALANCE_SELECT,
    },
  });
  return {
    status: row.paymentStatus,
    intent: row.paymentIntent,
    amount: row.amountPaise,
    back: row.amountPaise - refundableBalancePaise(row.amountPaise, row),
  };
};
export const refundsOf = ({ sideId }: Pick<Charge, "sideId">) =>
  prisma.refund.count({ where: { paymentId: sideId } });

/** The member opens a new order for the charge. */
export const retry = async (c: Charge) => {
  sessionUser.current = { id: c.userId };
  await retryAs(c);
};

/** What the member's page of extra charges still asks. */
export async function asked({ userId }: Pick<Charge, "userId">) {
  sessionUser.current = { id: userId };
  const res = await chargesPage();
  const { charges } = await res.json();
  return charges.map((c: { amountPaise: number }) => c.amountPaise);
}
/** The notices that the charge is no longer asked. */
export const bells = ({
  eventId,
  userId,
}: Pick<Charge, "eventId" | "userId">) =>
  prisma.notificationOutbox.findMany({
    where: {
      workflowId: "general-announcement",
      entityRef: `overage:${eventId}`,
      recipients: { has: userId },
    },
    select: { id: true },
  });

/** Every hold on the expert's pay for the plan that still stands because of the member's charge. */
export const payHolds = ({ parentId }: Pick<Charge, "parentId">) =>
  prisma.earningsHold.count({
    where: { reason: "OVERAGE", sourceRef: parentId, releasedAt: null },
  });

export const STATES = {
  paid: (c: Charge) => pay(c, EXTRA),
  unpaid: async () => undefined,
  lapsed: async (c: Charge) => {
    await retry(c);
    await fail(c);
  },
} as const;
export const CLOSES = {
  "the learner cancels": (p: Live) => cancelPlan(p, "learner"),
  "the expert cancels": (p: Live) => cancelPlan(p, "expert"),
  "the plan ends": endPlan,
} as const;
