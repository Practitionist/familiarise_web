/**
 * A mentorship closed and its expert was paid, then a ruling gives only the member money back for an extra session, on
 * real Postgres: pay the bank already sent goes by who lost that session, and each ruling is booked by itself.
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";

import {
  cancelPlan,
  drop,
  endPlan,
  EXTRA,
  held,
  noRefundTerms,
  parked,
  rule,
} from "./harness-extra-session";
import { postLedgerTxn } from "../../../lib/payments/ledger/post";
import { outstandingClawbackPaise } from "../../../lib/payments/payouts/clawback-recovery";
import prisma from "../../../lib/prisma";
import { runAsRegisteredPlatform } from "../../fixtures/gst-registered";
import { sweepOwed } from "../booking/harness-ban";
import { booked, type Charge, planOf, side } from "./harness-member-plan";
import { allFindingsOf, pay, refund } from "./harness-member-charge";

runAsRegisteredPlatform();

/** The expert's pay for one session. */
const PAY = 240_000;
const DAY_MS = 86_400_000;

/** All that is still the expert's of the plan was sent to their bank yesterday. */
async function paidOut(c: Charge): Promise<number> {
  const { expertProfileId } = c.sold.host;
  const shares = await prisma.expertEarnings.findMany({
    where: { paymentId: c.parentId },
    select: { id: true, expertSharePaise: true, refundedSharePaise: true },
  });
  const amountPaise = shares.reduce(
    (sum, s) => sum + Number(s.expertSharePaise) - Number(s.refundedSharePaise),
    0,
  );
  const sentAt = new Date(Date.now() - DAY_MS);
  const { id: payoutId } = await prisma.expertPayout.create({
    data: {
      expertProfileId,
      provider: "RAZORPAY",
      providerPayoutId: `pout_dbtier_${randomUUID()}`,
      amountPaise,
      netAmountPaise: amountPaise,
      status: "COMPLETED",
      method: "BANK_TRANSFER",
      idempotencyKey: `payout_dbtier_${randomUUID()}`,
      sendStartedAt: sentAt,
      processedAt: sentAt,
    },
    select: { id: true },
  });
  await prisma.expertEarnings.updateMany({
    where: { id: { in: shares.map((s) => s.id) } },
    data: { status: "PAID", payoutId, paidAt: sentAt },
  });
  await postLedgerTxn(prisma, {
    idempotencyKey: `payout:${payoutId}`,
    kind: "PAYOUT",
    payoutId,
    postings: [
      {
        account: { kind: "EXPERT_PAYABLE", expertProfileId },
        direction: "DEBIT",
        amountPaise,
      },
      { account: { kind: "CASH" }, direction: "CREDIT", amountPaise },
    ],
  });
  return amountPaise;
}

const owedBy = (c: Charge) =>
  outstandingClawbackPaise(prisma, {
    rail: "EXPERT",
    expertProfileId: c.sold.host.expertProfileId,
  });
/** What stays the expert's of the plan: what was sent, less what they owe back. */
const keeps = async (c: Charge, sentPaise: number) =>
  sentPaise - (await owedBy(c));
const memberBack = async (c: Charge) => {
  await sweepOwed(c.parentId);
  await sweepOwed(c.sideId);
  return (await side(c)).back;
};

/**
 * Two held and two past the limit cut short and cancelled on terms that refund nothing. The sponsor was refunded
 * ₹1,200.00 by hand, more than its ₹540.00 of GST on each of the two, so a ruling on them owes it nothing.
 */
async function twoCutShort() {
  const c = await booked("INVOICE", { cap: 2 });
  await pay(c);
  await refund(c, 120_000);
  await noRefundTerms(planOf(c));
  await held(planOf(c), 2);
  const third = await parked(planOf(c), 1, 5);
  const fourth = await parked(planOf(c), 0, 2);
  await rule(planOf(c), third, "CUT_SHORT");
  await rule(planOf(c), fourth, "CUT_SHORT");
  await cancelPlan(planOf(c), "learner");
  expect(await memberBack(c)).toBe(0);
  return { c, third, fourth, sent: await paidOut(c) };
}

describe("two extra sessions ruled one after the other", () => {
  it("the expert missed both: each ruling takes its own session's pay back", async () => {
    const { c, third, fourth, sent } = await twoCutShort();
    await rule(planOf(c), third, "HOST_ABSENT");
    expect(await memberBack(c)).toBe(EXTRA);
    expect(await keeps(c, sent)).toBe(3 * PAY);
    await rule(planOf(c), fourth, "HOST_ABSENT");
    expect(await memberBack(c)).toBe(2 * EXTRA);
    expect(await keeps(c, sent)).toBe(2 * PAY);
    expect(await allFindingsOf(c)).toEqual([]);
  });

  it("our side lost both: the expert keeps what the bank had sent, until a ruling blames them", async () => {
    const { c, third, fourth, sent } = await twoCutShort();
    for (const id of [third, fourth]) {
      await rule(planOf(c), id, "PLATFORM_OUTAGE");
    }
    expect(await memberBack(c)).toBe(2 * EXTRA);
    expect(await owedBy(c)).toBe(0);
    expect(await allFindingsOf(c)).toEqual([]);
    await rule(planOf(c), fourth, "HOST_ABSENT");
    expect(await memberBack(c)).toBe(2 * EXTRA);
    expect(await keeps(c, sent)).toBeLessThan(sent);
    expect(await allFindingsOf(c)).toEqual([]);
  });
});

it("the plan ends with its extra session never held: no one session is named, so the expert gives its pay back", async () => {
  const c = await booked("INVOICE");
  await pay(c, EXTRA);
  await refund(c, 120_000);
  await held(planOf(c), 3);
  await drop(planOf(c));
  const sent = await paidOut(c);
  await endPlan(planOf(c));
  expect(await memberBack(c)).toBe(EXTRA);
  expect(await keeps(c, sent)).toBe(3 * PAY);
  expect(await allFindingsOf(c)).toEqual([]);
});
