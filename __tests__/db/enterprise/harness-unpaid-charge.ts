/** Import first in a suite about a charge its member has not paid: the bookings that carry one, the support case about them, and what every side sees of it. */
import { randomUUID } from "node:crypto";

import { KINDS } from "./harness-member-paid";
import { topUp } from "./harness-extra-session";
import {
  book,
  type CheckoutBody,
  ofOrg,
  poolMember,
} from "./harness-mentorship-limit";
import { runTimeoutMemberOverages } from "../../../jobs/billing/timeout-member-overages";
import prisma from "../../../lib/prisma";
import { sweepAbandonedOverageCharges } from "../../../scripts/cleanup/sweep-abandoned-overage-charges";
import { futureAt, HOUR_MS, seedHost } from "../booking/harness";
import { sweepOwed } from "../booking/harness-ban";
import {
  consultationCheckout,
  publishEveryHour,
  seedConsultationPlan,
} from "../booking/harness-host";
import { sessionUser } from "../booking/harness-session";
import { seedCase } from "../seed";
import {
  addressedOrg,
  allFindingsOf,
  bill,
  booksOf,
  fail,
  pay,
  retry,
} from "./harness-member-charge";
import {
  asked,
  bells,
  booked,
  type Charge,
  type Funding,
  payHolds,
  side,
} from "./harness-member-plan";

export type Unpaid = Pick<
  Charge,
  "userId" | "orgId" | "parentId" | "sideId" | "eventId" | "appointmentId"
> & { chargePaise: number };

/** A consultation of ₹3,000.00 of which the sponsor pays ₹1,000.00 and the member the rest with a 10% surcharge. */
async function partPaid(rail: "INVOICE" | "WALLET"): Promise<Unpaid> {
  const host = await seedHost();
  await publishEveryHour(host);
  const { id } = await seedConsultationPlan(host, "Career call");
  await prisma.consultationPlan.update({
    where: { id },
    data: { pricePaise: 300_000 },
  });
  const member = await poolMember({
    overageBehavior: "CHARGE_MEMBER",
    creditBudgetPaise: 5_000_000,
    priceCapPerEngagementPaise: 100_000,
  });
  await addressedOrg(member);
  await prisma.orgDomainClaim.create({
    data: {
      organizationId: member.orgId,
      domain: `${randomUUID()}.example.invalid`,
      verificationToken: randomUUID(),
      verifiedAt: new Date(),
    },
  });
  await prisma.billingAccount.updateMany({
    where: { ownerOrgId: member.orgId },
    data: { fundingSource: rail, walletBalancePaise: null },
  });
  if (rail === "WALLET") await topUp(member, 5_000_000);
  await book(
    member,
    consultationCheckout(
      id,
      futureAt(6, 10),
      `q-${randomUUID()}`,
    ) as CheckoutBody,
  );
  const { parentPayment, ...charge } = await prisma.payment.findFirstOrThrow({
    where: { userId: member.userId, parentPaymentId: { not: null } },
    select: {
      id: true,
      amountPaise: true,
      overageEvents: { select: { id: true } },
      parentPayment: { select: { id: true, appointmentId: true } },
    },
  });
  return {
    ...member,
    sideId: charge.id,
    eventId: charge.overageEvents[0].id,
    chargePaise: charge.amountPaise,
    parentId: parentPayment!.id,
    appointmentId: parentPayment!.appointmentId!,
  };
}

const plan = async (funding: Funding) => ({
  ...(await booked(funding)),
  chargePaise: 335_400,
});
const whole = async (rail: "INVOICE" | "WALLET") => {
  const c = await KINDS.consultation(false, rail);
  return { ...c, eventId: c.eventIdOfCharge };
};

/** Each booking with a charge its member has not paid, by who pays what, and what the sponsor bears without the member's part. */
export const BOOKINGS = {
  "a mentorship by invoice": {
    make: () => plan("INVOICE"),
    sponsorPaise: 1_116_000,
  },
  "a mentorship from the wallet": {
    make: () => plan("WALLET"),
    sponsorPaise: 1_116_000,
  },
  "a mentorship on a licence": { make: () => plan("LICENSE"), sponsorPaise: 0 },
  "a consultation the sponsor pays in part, by invoice": {
    make: () => partPaid("INVOICE"),
    sponsorPaise: 100_000,
  },
  "a consultation the sponsor pays in part, from the wallet": {
    make: () => partPaid("WALLET"),
    sponsorPaise: 100_000,
  },
  "a consultation the member pays whole": {
    make: () => whole("INVOICE"),
    sponsorPaise: 0,
  },
} as const;
export type Booking = keyof typeof BOOKINGS;

/** The member opens an order for the charge, and it fails. */
async function lapse(c: Unpaid) {
  sessionUser.current = { id: c.userId };
  await retry(c);
  await fail(c);
}

/** How far the charge had gone when our team acts. */
export const UNPAID_STATES = {
  "not paid yet": async () => undefined,
  lapsed: lapse,
  "lapsed and billed to the sponsor": async (c: Unpaid) => {
    await lapse(c);
    await bill(c);
  },
} as const;
export type UnpaidState = keyof typeof UNPAID_STATES;

/** A support case of the learner's about the booking's payment. */
export const caseAbout = async (c: Unpaid) =>
  (
    await seedCase(c.userId, {
      category: "PAYMENT_ISSUE",
      organizationId: c.orgId,
      subjects: [
        { subjectType: "PAYMENT", subjectId: c.parentId, isPrimary: true },
      ],
    })
  ).id;

/** Twenty days pass, and both jobs that retire an unpaid charge run. */
export async function daysPass(c: Unpaid) {
  await prisma.overageEvent.updateMany({
    where: { id: c.eventId },
    data: { createdAt: new Date(Date.now() - 20 * 24 * HOUR_MS) },
  });
  await sweepAbandonedOverageCharges();
  await runTimeoutMemberOverages({});
}

/** The member's payment arrives after all; answers what of it went back. */
export async function paidLate(c: Unpaid) {
  await pay(c);
  await sweepOwed(c.sideId);
  return (await side(c)).back;
}

/** The charge, and what each side sees of it, once all that is owed was sent. */
export async function seen(c: Unpaid) {
  await sweepOwed(c.parentId);
  await sweepOwed(c.sideId);
  const { chargeStatus, chargeFailureReason, reversedAt } =
    await prisma.overageEvent.findUniqueOrThrow({
      where: { id: c.eventId },
      select: {
        chargeStatus: true,
        chargeFailureReason: true,
        reversedAt: true,
      },
    });
  const earnings = await prisma.expertEarnings.findMany({
    where: { paymentId: { in: [c.parentId, c.sideId] } },
    select: { expertSharePaise: true, refundedSharePaise: true },
  });
  const { engagementsUsed: used, overageCount: past } =
    await prisma.programAssignment.findFirstOrThrow({
      where: ofOrg(c.orgId),
      select: { engagementsUsed: true, overageCount: true },
    });
  return {
    status: chargeStatus,
    why: chargeFailureReason,
    dated: reversedAt !== null,
    asked: await asked(c),
    told: (await bells(c)).length,
    holds: await payHolds(c),
    sponsor: (await booksOf(c)).org,
    pay: earnings.reduce(
      (sum, e) =>
        sum + Number(e.expertSharePaise) - Number(e.refundedSharePaise),
      0,
    ),
    used,
    past,
    findings: await allFindingsOf(c),
  };
}
