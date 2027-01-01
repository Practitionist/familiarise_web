/** @vitest-environment node */
/** The bank takes a member's own card payment back: the booking's pay follows it, in the part that payment paid for. */
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

import {
  cancelAs,
  CHARGE,
  expertOf,
  KINDS,
  learnerOf,
  moveFirst,
  PAY,
  type PaidWhole,
  stateOf,
} from "./harness-member-paid";
import {
  handleDisputeCreated,
  handleDisputeUpdated,
} from "../../../app/api/webhooks/utils";
import { leaveEventSeat } from "../../../lib/booking/seat-leave";
import { releaseHeldEarnings } from "../../../lib/payments/payouts/earnings-hold-ops";
import prisma from "../../../lib/prisma";
import {
  holdPaymentForCase,
  releaseCaseHoldRows,
} from "../../../lib/support/case-holds";
import { reconcileDisputes } from "../../../scripts/disputes/reconcile-disputes";
import { NO_MONEY_OWED_PAYMENT } from "../../../scripts/earnings/release-earnings";
import { runAsRegisteredPlatform } from "../../fixtures/gst-registered";
import { sweepOwed } from "../booking/harness-ban";
import {
  clawback,
  clawbacksAgainst,
  seedCompletedPayout,
} from "../booking/harness-payouts";
import { seatCheckoutInput, seedWebinar } from "../booking/harness-seats";
import {
  cancelPlan,
  drop,
  endPlan,
  EXTRA,
  held,
  placed,
} from "./harness-extra-session";
import { seedCase } from "../seed";
import { allFindingsOf, pay } from "./harness-member-charge";
import { booked, planOf, STATES } from "./harness-member-plan";
import {
  book,
  type CheckoutBody,
  poolMember,
} from "./harness-mentorship-limit";

vi.mock("../../../lib/backoffice/money-limit", async () =>
  (
    await vi.importActual<typeof import("../booking/harness-edges")>(
      "../booking/harness-edges",
    )
  ).moneyBudgetMock(),
);
/** The dispute the gateway reports as lost to the poll. */
const mockPolled: {
  current: { id: string; chargeId: string; takenPaise: number } | null;
} = vi.hoisted(() => ({ current: null }));
vi.mock("../../../lib/payments/core/razorpay-disputes", async () => ({
  ...(await vi.importActual<
    typeof import("../../../lib/payments/core/razorpay-disputes")
  >("../../../lib/payments/core/razorpay-disputes")),
  getRazorpayDispute: async (disputeId: string) => {
    const polled = mockPolled.current;
    if (polled?.id !== disputeId) throw new Error("not this one");
    return {
      disputeId,
      status: "lost",
      evidence: {},
      isChargeRefundable: false,
      dueAt: undefined,
      paymentId: polled.chargeId,
      amountDeductedPaise: polled.takenPaise,
    };
  },
}));
runAsRegisteredPlatform();

const HALF = CHARGE / 2;

/** Opens a dispute on a member's own payment; `as` is the status it is first seen with. */
async function disputed(
  sideId: string,
  amountPaise: number,
  as = "open",
  taken: number | null = null,
) {
  const { gatewayPaymentId } = await prisma.payment.findUniqueOrThrow({
    where: { id: sideId },
    select: { gatewayPaymentId: true },
  });
  const id = `disp_member_${randomUUID()}`;
  const answer = await handleDisputeCreated(
    id,
    gatewayPaymentId!,
    amountPaise,
    "INR",
    "goods_not_received",
    as,
    null,
    false,
    { amountDeductedPaise: taken },
  );
  const decide = (status: string, figure: number | null) =>
    handleDisputeUpdated(id, status, null, null, figure);
  return {
    id,
    chargeId: gatewayPaymentId!,
    answer,
    decide,
    lose: () => decide("lost", amountPaise),
    win: () => decide("won", 0),
  };
}

type Booking = Pick<PaidWhole, "parentId">;
/** The booking's pay as it stands: each row's status, what is left of it, and the disputes that hold it. */
async function payOf({ parentId }: Booking) {
  const rows = await prisma.expertEarnings.findMany({
    where: { paymentId: parentId },
    select: {
      status: true,
      expertSharePaise: true,
      refundedSharePaise: true,
      holds: {
        where: { releasedAt: null, reason: "DISPUTE" },
        select: { id: true },
      },
    },
  });
  return {
    statuses: [...new Set(rows.map((r) => r.status))],
    left: rows.reduce(
      (sum, r) => sum + r.expertSharePaise - r.refundedSharePaise,
      0,
    ),
    held: rows.some((r) => r.holds.length > 0),
  };
}
const FREE = { statuses: ["PENDING"], left: PAY, held: false };
/** Whether a payout may take the booking's pay now. */
const payable = async ({ parentId }: Booking) =>
  (await prisma.expertEarnings.count({
    where: { paymentId: parentId, payment: NO_MONEY_OWED_PAYMENT },
  })) > 0;

describe("a booking its member paid whole", () => {
  it("open: the expert's pay is held and no payout may take it; won: it is free again", async () => {
    const c = await KINDS.consultation(true);
    expect(await payable(c)).toBe(true);
    const dispute = await disputed(c.sideId, CHARGE);
    expect(await payOf(c)).toEqual({
      statuses: ["HELD"],
      left: PAY,
      held: true,
    });
    expect(await payable(c)).toBe(false);
    await dispute.win();
    expect(await payOf(c)).toEqual(FREE);
    expect(await payable(c)).toBe(true);
    expect(await allFindingsOf(c)).toEqual([]);
  });
  it("lost, and told twice: all of it is taken back once, and the books balance", async () => {
    const c = await KINDS.consultation(true);
    const dispute = await disputed(c.sideId, CHARGE);
    await dispute.lose();
    await dispute.lose();
    expect(await payOf(c)).toMatchObject({ left: 0, held: false });
    expect(await allFindingsOf(c)).toEqual([]);
  });
  it("first seen lost: the same, in one event", async () => {
    const c = await KINDS.webinar(true);
    const { answer } = await disputed(c.sideId, CHARGE, "lost", CHARGE);
    expect(answer).toBeUndefined();
    expect(await payOf(c)).toMatchObject({ left: 0, held: false });
    expect(await allFindingsOf(c)).toEqual([]);
  });
  it("reopened, then lost with no figure: held until the figure comes", async () => {
    const c = await KINDS.consultation(true);
    const dispute = await disputed(c.sideId, CHARGE, "under_review");
    await dispute.decide("open", null);
    await dispute.decide("lost", null);
    expect(await payOf(c)).toMatchObject({ left: PAY, held: true });
    await dispute.lose();
    expect(await payOf(c)).toMatchObject({ left: 0, held: false });
  });
  it("lost, and found by the poll before any event: the same", async () => {
    const c = await KINDS.consultation(true);
    const dispute = await disputed(c.sideId, CHARGE);
    // Its answer is due tomorrow, so the poll reads it.
    await prisma.dispute.update({
      where: { disputeId: dispute.id },
      data: { dueAt: new Date(Date.now() + 86_400_000) },
    });
    mockPolled.current = { ...dispute, takenPaise: CHARGE };
    try {
      await reconcileDisputes();
    } finally {
      mockPolled.current = null;
    }
    expect(await payOf(c)).toMatchObject({ left: 0, held: false });
    expect(await allFindingsOf(c)).toEqual([]);
  });
  it("lost in two halves: each takes its half", async () => {
    const c = await KINDS.consultation(true);
    await (await disputed(c.sideId, HALF)).lose();
    expect(await payOf(c)).toEqual({ ...FREE, left: PAY / 2 });
    await (await disputed(c.sideId, HALF)).lose();
    expect(await payOf(c)).toMatchObject({ left: 0, held: false });
    expect(await allFindingsOf(c)).toEqual([]);
  });
  it("half lost, then cancelled late for half: the bank's half was the member's, and the expert keeps the other", async () => {
    const c = await KINDS.consultation(true);
    await (await disputed(c.sideId, HALF)).lose();
    await moveFirst(c, 10);
    await cancelAs(c, learnerOf(c));
    expect(await stateOf(c)).toMatchObject({ memberBack: HALF, pay: PAY / 2 });
  });
  it("half lost, then cancelled by the expert: the rest comes back, once", async () => {
    const c = await KINDS.consultation(true);
    await (await disputed(c.sideId, HALF)).lose();
    await cancelAs(c, expertOf(c));
    expect(await stateOf(c)).toMatchObject({
      memberBack: CHARGE,
      pay: 0,
      findings: [],
    });
  });
  it("half refunded, then the rest lost: the other half", async () => {
    const c = await KINDS.consultation(true);
    await moveFirst(c, 10);
    await cancelAs(c, learnerOf(c));
    expect((await stateOf(c)).pay).toBe(PAY / 2);
    await (await disputed(c.sideId, HALF)).lose();
    expect(await stateOf(c)).toMatchObject({ pay: 0, findings: [] });
  });
  it.each(["lost", "won"] as const)(
    "the expert cancels while the dispute is open, then it is %s: the member gets it once, and the pay comes back once",
    async (verdict) => {
      const c = await KINDS.consultation(true);
      const dispute = await disputed(c.sideId, CHARGE);
      await cancelAs(c, expertOf(c));
      expect(await stateOf(c)).toMatchObject({ memberBack: 0, pay: 0 });
      await (verdict === "lost" ? dispute.lose() : dispute.win());
      expect(await stateOf(c)).toMatchObject({
        memberBack: CHARGE,
        pay: 0,
        findings: [],
      });
    },
  );
  it("a support case on it holds the booking's pay, and an operator cannot let pay go while the dispute is open", async () => {
    const c = await KINDS.consultation(true);
    const { id: caseId } = await seedCase(c.userId);
    const note = "The learner says the session never ran";
    await prisma.$transaction((tx) =>
      holdPaymentForCase(tx, { caseId, paymentId: c.sideId, note }),
    );
    expect(await payOf(c)).toMatchObject({ statuses: ["HELD"] });
    await prisma.$transaction((tx) =>
      releaseCaseHoldRows(tx, {
        caseId,
        paymentId: c.sideId,
        releasedById: null,
      }),
    );
    expect(await payOf(c)).toEqual(FREE);
    await disputed(c.sideId, CHARGE);
    const { id } = await prisma.expertEarnings.findFirstOrThrow({
      where: { paymentId: c.parentId },
      select: { id: true },
    });
    await expect(
      releaseHeldEarnings(prisma, id, "looks fine to me", c.host.userId),
    ).rejects.toMatchObject({ code: "EARNING_HAS_OPEN_CLAIM" });
  });
  it("already paid out: the expert owes it back, once", async () => {
    const c = await KINDS.consultation(true);
    const payoutId = await seedCompletedPayout(c.host.expertProfileId, PAY);
    await prisma.expertEarnings.updateMany({
      where: { paymentId: c.parentId },
      data: { status: "PAID", payoutId },
    });
    const dispute = await disputed(c.sideId, CHARGE);
    expect(await payOf(c)).toMatchObject({ statuses: ["PAID"], left: PAY });
    await dispute.lose();
    await dispute.lose();
    expect(await clawbacksAgainst(payoutId)).toEqual([clawback(PAY)]);
  });
});

describe("an extra session of a mentorship, beside those its sponsor paid for", () => {
  /** Four sessions of ₹3,000; the expert earns ₹2,400 for each. */
  const ONE = 240_000;
  const WHOLE = 4 * ONE;
  async function plan(funding: "INVOICE" | "WALLET" = "INVOICE") {
    const c = await booked(funding);
    await STATES.paid(c);
    return c;
  }
  const sponsorsPart = (parentId: string) =>
    prisma.payment.findUniqueOrThrow({
      where: { id: parentId },
      select: {
        amountPaise: true,
        legs: { select: { source: true, amountPaise: true } },
        appointment: { select: { mentorship: { select: { status: true } } } },
      },
    });
  it.each(["INVOICE", "WALLET"] as const)(
    "lost: the pay of that session comes back, and the sponsor's part and the plan stay (%s)",
    async (funding) => {
      const c = await plan(funding);
      const sponsor = await sponsorsPart(c.parentId);
      const dispute = await disputed(c.sideId, EXTRA);
      expect(await payOf(c)).toMatchObject({ left: WHOLE, held: true });
      await dispute.lose();
      expect(await payOf(c)).toMatchObject({ left: WHOLE - ONE, held: false });
      // Rows of the client carry a printer, so they are compared by value.
      expect(await sponsorsPart(c.parentId)).toMatchObject({ ...sponsor });
      expect(await allFindingsOf(c)).toEqual([]);
    },
  );
  it("lost, then the session is dropped and never replaced: its pay comes back once", async () => {
    const c = await plan();
    await (await disputed(c.sideId, EXTRA)).lose();
    await drop(planOf(c));
    await held(planOf(c), 3);
    await endPlan(planOf(c));
    expect(await payOf(c)).toMatchObject({ left: WHOLE - ONE });
    expect(await allFindingsOf(c)).toEqual([]);
  });
  it("lost, then the expert cancels with nothing held: all the pay comes back", async () => {
    const c = await plan();
    await (await disputed(c.sideId, EXTRA)).lose();
    await cancelPlan(planOf(c), "expert");
    expect(await payOf(c)).toMatchObject({ left: 0 });
  });
  it("two charges on one plan: each dispute holds for itself, and each loss takes its own session's pay", async () => {
    const c = await placed("INVOICE", {
      cap: 2,
      batches: [3, 1],
      terms: { overageBehavior: "CHARGE_MEMBER" },
    });
    const sides = await prisma.payment.findMany({
      where: { parentPaymentId: c.parentId },
      orderBy: { createdAt: "asc" },
      select: { id: true },
    });
    expect(sides).toHaveLength(2);
    for (const { id } of sides) await pay({ sideId: id });
    const first = await disputed(sides[0].id, EXTRA);
    const second = await disputed(sides[1].id, EXTRA);
    await first.win();
    expect(await payOf(c)).toMatchObject({ left: WHOLE, held: true });
    await second.lose();
    expect(await payOf(c)).toMatchObject({ left: WHOLE - ONE, held: false });
    await (await disputed(sides[0].id, EXTRA)).lose();
    expect(await payOf(c)).toMatchObject({ left: WHOLE - 2 * ONE });
    expect(await allFindingsOf(c)).toEqual([]);
  });
});

it("a webinar seat of ₹3,000 of which the sponsor pays ₹1,000: the pay follows the learner's ₹2,540 of the ₹3,540 with GST", async () => {
  const member = await poolMember({
    overageBehavior: "CHARGE_MEMBER",
    creditBudgetPaise: 5_000_000,
    priceCapPerEngagementPaise: 100_000,
  });
  const event = await seedWebinar({ capacity: 20, price: 300_000 });
  await book(
    member,
    seatCheckoutInput(event, `q-${randomUUID()}`) as CheckoutBody,
  );
  const charge = await prisma.payment.findFirstOrThrow({
    where: { userId: member.userId, parentPaymentId: { not: null } },
    select: { id: true, amountPaise: true, parentPaymentId: true },
  });
  const c = { sideId: charge.id, parentId: charge.parentPaymentId! };
  await pay(c);
  const { left } = await payOf(c);
  const kept = left - Math.floor((left * 254_000) / 354_000);
  await (await disputed(c.sideId, charge.amountPaise)).lose();
  expect(await payOf(c)).toMatchObject({ left: kept, held: false });
  await leaveEventSeat({
    kind: "webinar",
    eventId: event.webinarId,
    userId: member.userId,
    actorUserId: event.host.userId,
    isSelfLeave: false,
  });
  await sweepOwed(c.parentId);
  expect(await payOf(c)).toMatchObject({ left: 0 });
  // The seed puts money on the wallet without its top-up journal.
  expect(await allFindingsOf(member)).toEqual(["WALLET_BALANCE_DRIFT"]);
});
