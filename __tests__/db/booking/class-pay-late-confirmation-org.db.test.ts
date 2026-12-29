/**
 * The part of an organisation's share the platform left with it for a session its own problem lost, on real Postgres,
 * when the payout that carried it fails, is confirmed by the bank after all, and is handed back.
 */
import { expect, it, vi } from "vitest";
import "./harness-guard-mocks";
import "./harness-incident-walk";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import {
  accrue,
  classWithSeat,
  DAY_MS,
  orgRow,
  realRefundsEachTest,
  ruled,
  rulesHeld,
} from "./harness-class-pay";
import { noMakeUp, PRICE, standing } from "./harness-pay-by-fault";
import { outstandingClawbackPaise } from "../../../lib/payments/payouts/clawback-recovery";
import {
  markOrgPayoutCompleted,
  markOrgPayoutFailed,
  markOrgPayoutReversed,
} from "../../../lib/payments/payouts/org-payout-service";
import { releaseEarningsFromHold } from "../../../scripts/earnings/release-earnings";

vi.mock("../../../lib/feature-flags", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/feature-flags")>(
    "../../../lib/feature-flags",
  )),
  ENABLE_HOST_ORGS: true,
}));

realRefundsEachTest();

/** 30% of the sale, and of one session of it. */
const ORG_SHARE = (PRICE * 3) / 10;
const ONE = ORG_SHARE / 4;

/** Four sessions' part of the organisation is at the bank. */
async function sentPayout() {
  const w = await classWithSeat({ price: PRICE });
  await accrue(w.seat.paymentId);
  for (const n of [1, 2, 3, 4]) await rulesHeld(w.cls, n);
  await releaseEarningsFromHold();
  const row = await orgRow(w.seat.paymentId);
  expect(row).toMatchObject({ status: "READY", orgSharePaise: ORG_SHARE });
  const sentAt = new Date(Date.now() - 30 * DAY_MS);
  const payout = await prisma.organizationPayout.create({
    data: {
      organizationId: w.orgId,
      amountPaise: BigInt(ORG_SHARE),
      netPayoutPaise: BigInt(ORG_SHARE),
      grossRevenuePaise: BigInt(ORG_SHARE),
      platformFeePaise: BigInt(0),
      status: "PROCESSING",
      sendStartedAt: sentAt,
      paymentGateway: "RAZORPAY",
      gatewayPayoutId: `pout_${randomUUID()}`,
      periodStart: sentAt,
      periodEnd: new Date(),
    },
  });
  await prisma.organizationEarnings.update({
    where: { id: row.id },
    data: { status: "BATCHED", orgPayoutId: payout.id },
  });
  return { ...w, payout };
}
/** A platform problem voids session 4 while that part is at the bank. */
async function keptInFlight() {
  const w = await sentPayout();
  await ruled(w.cls, 4, "PLATFORM_OUTAGE");
  await noMakeUp(w, 4);
  return w;
}
type World = Awaited<ReturnType<typeof keptInFlight>>;
const books = async (w: World) => {
  const org = { paymentId: w.seat.paymentId, payoutId: w.payout.id };
  // The expert's unsent share of session 4 was reversed, so only the organisation's part is on goodwill.
  return {
    owes: await outstandingClawbackPaise(prisma, {
      rail: "ORG",
      organizationId: w.orgId,
    }),
    borneByPlatform: await standing("PLATFORM_GOODWILL", org),
    stillOwedToOrg: -(await standing("ORG_PAYABLE", org)) || 0,
  };
};

it("failed, then confirmed: the platform bears that part again; handed back: it stops", async () => {
  const w = await keptInFlight();
  expect(await books(w)).toMatchObject({ owes: 0, borneByPlatform: ONE });

  await markOrgPayoutFailed(w.payout.id, "bank refused");
  expect(await books(w)).toEqual({
    owes: 0,
    borneByPlatform: 0,
    stillOwedToOrg: 3 * ONE,
  });

  for (const wasNoOp of [false, true]) {
    expect(await markOrgPayoutCompleted(w.payout.id)).toMatchObject({
      wasNoOp,
      status: "COMPLETED",
    });
    expect(await books(w)).toEqual({
      owes: 0,
      borneByPlatform: ONE,
      stillOwedToOrg: 0,
    });
  }

  for (const wasNoOp of [false, true]) {
    expect(
      await markOrgPayoutReversed(w.payout.id, "account closed"),
    ).toMatchObject({ wasNoOp });
    expect(await books(w)).toEqual({
      owes: 0,
      borneByPlatform: 0,
      stillOwedToOrg: 3 * ONE,
    });
  }
  // The class has not ended and session 4 gave its date away, so the rest waits undated for the class's end.
  expect(await orgRow(w.seat.paymentId)).toMatchObject({
    status: "PENDING",
    holdUntilAt: null,
    orgPayoutId: null,
    refundedAmountPaise: ONE,
  });
});

it("a later refund the platform does not bear comes from the rest, and a returned payout ends the platform's cost once", async () => {
  const w = await keptInFlight();
  await markOrgPayoutCompleted(w.payout.id);
  await ruled(w.cls, 3, "CUT_SHORT");
  await noMakeUp(w, 3);

  await markOrgPayoutReversed(w.payout.id, "account closed");

  expect(await books(w)).toEqual({
    owes: 0,
    borneByPlatform: 0,
    stillOwedToOrg: 2 * ONE,
  });
});

it.each([
  ["the platform's: it bears that part", "PLATFORM_OUTAGE", 0, ONE],
  ["the expert's: the organisation owes that part", "CUT_SHORT", ONE, 0],
] as const)(
  "a session lost after the payout failed, then the bank confirms it. The fault is %s, until the bank hands it back",
  async (_who, outcome, owes, borneByPlatform) => {
    const w = await sentPayout();
    await markOrgPayoutFailed(w.payout.id, "bank refused");
    await ruled(w.cls, 4, outcome);
    await noMakeUp(w, 4);
    const back = { owes: 0, borneByPlatform: 0, stillOwedToOrg: 3 * ONE };
    expect(await books(w)).toEqual(back);

    for (const wasNoOp of [false, true]) {
      expect(await markOrgPayoutCompleted(w.payout.id)).toMatchObject({
        wasNoOp,
      });
      expect(await books(w)).toEqual({
        owes,
        borneByPlatform,
        stillOwedToOrg: 0,
      });
    }

    await markOrgPayoutReversed(w.payout.id, "account closed");
    expect(await books(w)).toEqual(back);
  },
);
