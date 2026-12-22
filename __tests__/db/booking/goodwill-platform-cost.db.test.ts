/**
 * Goodwill costs the expert and the host organisation nothing: after goodwill and a close, their share is what the
 * same close leaves without the goodwill, also where goodwill had used up the money the close owed. Real Postgres,
 * the real refund writer. A ₹6,000 plan of four ₹1,500 sessions; the expert's part is ₹1,200 a session, a host
 * organisation's ₹100, the platform's ₹200.
 */
import "./harness-guard-mocks";
import "./harness-incident-walk";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { seedCase } from "../seed";
import { postLedgerTxn } from "../../../lib/payments/ledger/post";
import { settleDisputeVerdict } from "../../../app/api/webhooks/utils";
import { settleCancelledSessions } from "../../../scripts/appointments/settle-cancelled-sessions";
import { HOUR_MS } from "./harness";
import { banLearner } from "./harness-ban";
import { shownCancelBody } from "./harness-cancel-quote";
import { hostCancels, learnerCancels } from "./harness-class-series";
import { refundDoor } from "./harness-edges";
import { declareOver } from "./harness-incident";
import {
  payFromWallet,
  seedHalfHeldPlan,
  type SeededPlan,
} from "./harness-outage-plan";
import { clawbacksAgainst, seedCompletedPayout } from "./harness-payouts";
import { noRefundPolicy } from "./harness-plans";
import { refundedPaise } from "./harness-refunds";
import { sessionUser } from "./harness-session";

const DAY_MS = 24 * HOUR_MS;
const PRICE = 600_000;
const SPLIT = { expert: 120_000, org: 10_000, fee: 20_000 };

const writer = () =>
  jest.requireActual<
    typeof import("../../../lib/payments/operations/booking-refund")
  >("../../../lib/payments/operations/booking-refund").refundBookingPayment;
beforeEach(() => {
  refundDoor.refundBookingPayment.mockReset();
  refundDoor.refundBookingPayment.mockImplementation(writer());
});

type Rail = "card" | "wallet" | "invoice";

/** The plan with `held` of its two placed sessions held and the other taken off the calendar, its sale booked. */
async function plan(held: 0 | 1 | 2, rail: Rail = "card") {
  const seeded = await seedHalfHeldPlan(new Date(Date.now() + 7 * DAY_MS));
  await prisma.appointmentOccurrence.updateMany({
    where: { id: { in: seeded.occurrenceIds.slice(held) } },
    data: { deletedAt: new Date(), completionStatus: "CANCELLED" },
  });
  if (rail !== "card") await payFromWallet(seeded);
  if (rail === "invoice") {
    await prisma.paymentLeg.updateMany({
      where: { paymentId: seeded.paymentId },
      data: { source: "INVOICE_ACCRUAL" },
    });
  }
  const org = await prisma.organization.create({
    data: { name: "Host", slug: `db-tier-${randomUUID()}`, status: "ACTIVE" },
  });
  await prisma.expertEarnings.createMany({
    data: [0, 1, 2, 3].map((cycleOrdinal) => ({
      expertProfileId: seeded.host.expertProfileId,
      paymentId: seeded.paymentId,
      grossAmountPaise: BigInt(PRICE / 4),
      platformFeePaise: BigInt(SPLIT.fee),
      expertSharePaise: BigInt(SPLIT.expert),
      cycleOrdinal,
      status: "PENDING" as const,
      holdUntilAt: cycleOrdinal < held ? new Date(Date.now() + DAY_MS) : null,
    })),
  });
  await prisma.organizationEarnings.create({
    data: {
      organizationId: org.id,
      paymentId: seeded.paymentId,
      grossAmountPaise: BigInt(PRICE),
      orgSharePaise: BigInt(4 * SPLIT.org),
      expertSharePaise: BigInt(4 * SPLIT.expert),
      platformFeePaise: BigInt(4 * SPLIT.fee),
      status: "PENDING",
    },
  });
  await postLedgerTxn(prisma, {
    idempotencyKey: `booking:${seeded.paymentId}`,
    kind: "BOOKING",
    paymentId: seeded.paymentId,
    postings: [
      {
        account: { kind: "GATEWAY_CLEARING" },
        direction: "DEBIT",
        amountPaise: PRICE,
      },
      {
        account: {
          kind: "EXPERT_PAYABLE",
          expertProfileId: seeded.host.expertProfileId,
        },
        direction: "CREDIT",
        amountPaise: 4 * SPLIT.expert,
      },
      {
        account: { kind: "ORG_PAYABLE", organizationId: org.id },
        direction: "CREDIT",
        amountPaise: 4 * SPLIT.org,
      },
      {
        account: { kind: "PLATFORM_FEE" },
        direction: "CREDIT",
        amountPaise: 4 * SPLIT.fee,
      },
    ],
  });
  return seeded;
}

const gives = (p: SeededPlan, amountPaise: number) =>
  writer()({
    paymentId: p.paymentId,
    amountPaise,
    reason: "ops refund: sorry",
    dedupeKey: `ops:${randomUUID()}`,
    initiatedByUserId: p.host.userId,
    keepSeatIfPartial: true,
    settlesOwedByHand: true,
    purpose: "GOODWILL",
  });

/** What the expert and the organisation keep, in paise. */
async function kept(p: SeededPlan) {
  const expert = await prisma.expertEarnings.aggregate({
    where: { paymentId: p.paymentId },
    _sum: { expertSharePaise: true, refundedSharePaise: true },
  });
  const org = await prisma.organizationEarnings.aggregate({
    where: { paymentId: p.paymentId },
    _sum: { orgSharePaise: true, refundedAmountPaise: true },
  });
  return {
    expert:
      Number(expert._sum.expertSharePaise) -
      Number(expert._sum.refundedSharePaise),
    org: Number(org._sum.orgSharePaise) - Number(org._sum.refundedAmountPaise),
  };
}

/** Each account's balance over the payment's journals, debits positive. */
async function balances(p: SeededPlan) {
  const entries = await prisma.ledgerEntry.findMany({
    where: { transaction: { paymentId: p.paymentId } },
    select: {
      direction: true,
      amountPaise: true,
      account: { select: { kind: true } },
    },
  });
  const by: Record<string, number> = {};
  for (const e of entries) {
    by[e.account.kind] =
      (by[e.account.kind] ?? 0) +
      (e.direction === "DEBIT" ? 1 : -1) * Number(e.amountPaise);
  }
  return by;
}

const CLOSES: Record<string, (p: SeededPlan) => Promise<unknown>> = {
  "the learner's cancel": async (p) =>
    expect((await learnerCancels(p.learner, p.appointmentId)).status).toBe(200),
  "the expert's cancel": async (p) => {
    sessionUser.current = {
      id: p.host.userId,
      role: "CONSULTANT",
      expertProfileId: p.host.expertProfileId,
      learnerProfileId: null,
      name: "Host",
    };
    const shown = await shownCancelBody(p.appointmentId);
    expect((await hostCancels(p.host, p.appointmentId, shown)).status).toBe(
      200,
    );
  },
  "the plan's end": async (p) => {
    await prisma.mentorship.update({
      where: { id: p.mentorshipId },
      data: { planEndsAt: new Date(Date.now() - HOUR_MS) },
    });
    await settleCancelledSessions();
  },
  "a ban": async (p) =>
    expect((await banLearner(p.host.userId)).failures).toEqual([]),
  "a lost chargeback of the whole payment": async (p) => {
    const dispute = await prisma.dispute.create({
      data: {
        disputeId: `disp_dbtier_${randomUUID()}`,
        paymentId: p.paymentId,
        amountPaise: BigInt(PRICE),
        reason: "fraudulent",
        status: "LOST",
        paymentGateway: "RAZORPAY",
        decidedAt: new Date(),
        deductedAmountPaise: BigInt(PRICE),
      },
    });
    await prisma.$transaction((tx) =>
      settleDisputeVerdict(
        tx,
        {
          id: dispute.id,
          disputeId: dispute.disputeId,
          amountPaise: PRICE,
          paymentId: p.paymentId,
          payment: { amountPaise: PRICE },
        },
        "LOST",
        PRICE,
      ),
    );
  },
};

const CASES = Object.keys(CLOSES).flatMap((close) =>
  (
    [
      [50_000, 0],
      [200_000, 1],
      [600_000, 0],
      [600_000, 1],
      [33_333, 2],
    ] as const
  ).map(([goodwill, held]) => [close, goodwill, held] as const),
);

it.each(CASES)(
  "%s after %i paise of goodwill, %i held, leaves the expert and the organisation what it leaves without the goodwill",
  async (close, goodwill, held) => {
    const without = await plan(held);
    await CLOSES[close](without);
    const p = await plan(held);
    await gives(p, goodwill);
    expect(await kept(p)).toEqual({
      expert: 4 * SPLIT.expert,
      org: 4 * SPLIT.org,
    });

    await CLOSES[close](p);

    expect(await kept(p)).toEqual(await kept(without));
    expect(await refundedPaise(p.paymentId)).toBe(
      close === "a lost chargeback of the whole payment"
        ? goodwill
        : Math.min(PRICE, (await refundedPaise(without.paymentId)) + goodwill),
    );
  },
);

it.each(["card", "wallet", "invoice"] as const)(
  "₹500 of goodwill on a %s payment is the platform's cost on its own ledger line",
  async (rail) => {
    const p = await plan(2, rail);
    const before = await balances(p);

    await gives(p, 50_000);

    const after = await balances(p);
    expect(after.PLATFORM_GOODWILL).toBe(50_000);
    for (const account of ["EXPERT_PAYABLE", "ORG_PAYABLE", "PLATFORM_FEE"]) {
      expect(after[account]).toBe(before[account]);
    }
  },
);

it("goodwill that a full cancel owed anyway costs the platform nothing in the end", async () => {
  const p = await plan(0);
  await gives(p, 50_000);
  await CLOSES["the learner's cancel"](p);

  const after = await balances(p);
  expect(after).toMatchObject({
    PLATFORM_GOODWILL: 0,
    EXPERT_PAYABLE: 0,
    ORG_PAYABLE: 0,
    PLATFORM_FEE: 0,
  });
});

it.each(["the learner's cancel", "the plan's end"])(
  "%s with nothing left to send takes the share back once, however often it is retried",
  async (close) => {
    const p = await plan(1);
    await gives(p, PRICE);
    await CLOSES[close](p);
    const once = await kept(p);
    expect(once).toEqual({ expert: SPLIT.expert, org: SPLIT.org });

    if (close === "the plan's end") await settleCancelledSessions();
    else await learnerCancels(p.learner, p.appointmentId);

    expect(await kept(p)).toEqual(once);
    expect(await refundedPaise(p.paymentId)).toBe(PRICE);
    expect(
      await prisma.ledgerTransaction.count({
        where: {
          paymentId: p.paymentId,
          idempotencyKey: { startsWith: "goodwill-covered:" },
        },
      }),
    ).toBe(1);
  },
);

it("a share already paid out becomes the expert's debt when goodwill had used up the close's money", async () => {
  const p = await plan(0);
  const payoutId = await seedCompletedPayout(
    p.host.expertProfileId,
    4 * SPLIT.expert,
  );
  await prisma.expertEarnings.updateMany({
    where: { paymentId: p.paymentId },
    data: { status: "PAID", payoutId, paidAt: new Date() },
  });
  await gives(p, PRICE);
  expect(await clawbacksAgainst(payoutId)).toEqual([]);

  await CLOSES["the learner's cancel"](p);

  expect(await clawbacksAgainst(payoutId)).toEqual([
    [
      `CREDIT EXPERT_PAYABLE ${4 * SPLIT.expert}`,
      `DEBIT EXPERT_RECEIVABLE ${4 * SPLIT.expert}`,
    ],
  ]);
});

it("a refund of everything left takes back the whole share, as it does without goodwill", async () => {
  const p = await plan(2);
  await gives(p, 50_000);

  await writer()({
    paymentId: p.paymentId,
    amountPaise: PRICE - 50_000,
    reason: "ops refund: all of it",
    dedupeKey: `ops:${randomUUID()}`,
    initiatedByUserId: p.host.userId,
    settlesOwedByHand: true,
  });

  expect(await kept(p)).toEqual({ expert: 0, org: 0 });
});

it.each(["the learner's cancel", "the plan's end"])(
  "a session support took off the plan, refunded short because of goodwill, is not the expert's after %s",
  async (close) => {
    const removes = async (p: SeededPlan, paise: number) => {
      const refund = await writer()({
        paymentId: p.paymentId,
        amountPaise: paise,
        reason: "one session",
        dedupeKey: `case-recommendation:${randomUUID()}`,
        initiatedByUserId: p.host.userId,
        keepSeat: true,
        settlesOwedByHand: true,
      });
      const supportCase = await seedCase(p.learner.userId);
      await prisma.supportFinancialRecommendation.create({
        data: {
          caseId: supportCase.id,
          paymentId: p.paymentId,
          proposedById: p.host.userId,
          clientActionId: randomUUID(),
          amountPaise: BigInt(paise),
          reason: "one session",
          sessionsRemoved: 1,
          isApproved: true,
          decidedAt: new Date(),
          decidedById: p.host.userId,
          refundId: refund.refundId,
        },
      });
      await prisma.mentorship.update({
        where: { id: p.mentorshipId },
        data: { sessionsRefunded: 1 },
      });
    };
    const without = await plan(1);
    await removes(without, PRICE / 4);
    await CLOSES[close](without);
    const p = await plan(1);
    await gives(p, 550_000);
    await removes(p, 50_000);

    await CLOSES[close](p);

    expect(await kept(p)).toEqual(await kept(without));
    expect(await refundedPaise(p.paymentId)).toBe(PRICE);
  },
);

it("a session support chose to refund in part keeps its price: goodwill is no reason to take back the rest", async () => {
  const p = await plan(1);
  const removes = async (q: SeededPlan) => {
    await writer()({
      paymentId: q.paymentId,
      amountPaise: 100_000,
      reason: "part of one session",
      dedupeKey: `ops:${randomUUID()}`,
      initiatedByUserId: q.host.userId,
      keepSeat: true,
      settlesOwedByHand: true,
    });
    await prisma.mentorship.update({
      where: { id: q.mentorshipId },
      data: { sessionsRefunded: 1 },
    });
  };
  const without = await plan(1);
  await removes(without);
  await CLOSES["the learner's cancel"](without);
  await gives(p, 50_000);
  await removes(p);
  await CLOSES["the learner's cancel"](p);

  expect(await kept(p)).toEqual(await kept(without));
});

it.each(
  ["the learner's cancel", "the plan's end"].flatMap((close) =>
    [50_000, 500_000, PRICE].map((goodwill) => [close, goodwill] as const),
  ),
)(
  "an outage found after %s and %i paise of goodwill takes back its session's share as without the goodwill",
  async (close, goodwill) => {
    const run = async (given: number) => {
      const p = await plan(1);
      await noRefundPolicy(p.appointmentId);
      if (given) await gives(p, given);
      await CLOSES[close](p);
      await declareOver(p.hit, p.host.userId);
      await settleOwed(p);
      return kept(p);
    };

    expect(await run(goodwill)).toEqual(await run(0));
  },
);

/** The refund an outage stamped, sent. */
async function settleOwed(p: SeededPlan) {
  const owed = await prisma.payment.findUniqueOrThrow({
    where: { id: p.paymentId },
    select: { refundOwedKey: true, refundOwedPaise: true },
  });
  if (!owed.refundOwedKey) return;
  await writer()({
    paymentId: p.paymentId,
    amountPaise: Number(owed.refundOwedPaise),
    reason: "owed",
    dedupeKey: owed.refundOwedKey,
    keepSeatIfPartial: true,
  });
}
