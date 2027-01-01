/**
 * Goodwill costs the expert and the host organisation nothing: after goodwill and a close, their share is what the
 * same close leaves without the goodwill, also where goodwill had used up the money the close owed. Real Postgres,
 * the real refund writer. A ₹6,000 plan of four ₹1,500 sessions; the expert's part is ₹1,200 a session, a host
 * organisation's ₹100, the platform's ₹200. Goodwill of the whole price is itself the close: the plan ends in the
 * refund's own transaction, and the shares of the sessions held are all that is left.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import "./harness-guard-mocks";
import "./harness-incident-walk";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { seedCase } from "../seed";
import { postLedgerTxn } from "../../../lib/payments/ledger/post";
import { failRefund } from "../../../lib/payments/operations/refund-owed";
import { placeEarningsHolds } from "../../../lib/payments/payouts/earnings-holds";
import {
  handleRefundCreated,
  settleDisputeVerdict,
} from "../../../app/api/webhooks/utils";
import { syncPaymentEarnings } from "../../../scripts/earnings/sync-payment-earnings";
import { settleCancelledSessions } from "../../../scripts/appointments/settle-cancelled-sessions";
import { HOUR_MS } from "./harness";
import { banLearner, sweepOwed } from "./harness-ban";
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

const { refundBookingPayment: realRefundBookingPayment } =
  await vi.importActual<
    typeof import("../../../lib/payments/operations/booking-refund")
  >("../../../lib/payments/operations/booking-refund");
const writer = () => realRefundBookingPayment;
beforeEach(() => {
  refundDoor.refundBookingPayment.mockReset();
  refundDoor.refundBookingPayment.mockImplementation(writer());
});

type Rail = "card" | "wallet" | "invoice";

/** The plan with `held` of its two placed sessions held and the other taken off the calendar. */
async function seeds(held: 0 | 1 | 2, rail: Rail = "card") {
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
  return seeded;
}

/** {@link seeds}, its sale booked. */
async function plan(held: 0 | 1 | 2, rail: Rail = "card", gstPaise = 0) {
  const seeded = await seeds(held, rail);
  if (gstPaise > 0) {
    await prisma.payment.update({
      where: { id: seeded.paymentId },
      data: { taxAmountPaise: BigInt(gstPaise) },
    });
  }
  await sale(seeded, held, gstPaise);
  return seeded;
}

/** The payment's earnings and its sale on the ledger, with `held` sessions delivered. */
async function sale(seeded: SeededPlan, held: number, gstPaise = 0) {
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
        account: { kind: "GATEWAY_CLEARING" as const },
        direction: "DEBIT" as const,
        amountPaise: PRICE,
      },
      {
        account: {
          kind: "EXPERT_PAYABLE" as const,
          expertProfileId: seeded.host.expertProfileId,
        },
        direction: "CREDIT" as const,
        amountPaise: 4 * SPLIT.expert,
      },
      {
        account: { kind: "ORG_PAYABLE" as const, organizationId: org.id },
        direction: "CREDIT" as const,
        amountPaise: 4 * SPLIT.org,
      },
      {
        account: { kind: "PLATFORM_FEE" as const },
        direction: "CREDIT" as const,
        amountPaise: 4 * SPLIT.fee - gstPaise,
      },
      {
        account: { kind: "GST_PAYABLE" as const },
        direction: "CREDIT" as const,
        amountPaise: gstPaise,
      },
    ].filter((posting) => posting.amountPaise > 0),
  });
}

const gives = (
  p: SeededPlan,
  amountPaise: number,
  dedupeKey = `ops:${randomUUID()}`,
) =>
  writer()({
    paymentId: p.paymentId,
    amountPaise,
    reason: "ops refund: sorry",
    dedupeKey,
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
      role: "EXPERT",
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
    await settleCancelledSessions({ limit: 200 });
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
    // As the dispute's opening does: a loss takes back only what it froze.
    const unpaid = {
      where: { paymentId: p.paymentId, status: "PENDING" as const },
      select: { id: true },
    };
    const expert = await prisma.expertEarnings.findMany(unpaid);
    const org = await prisma.organizationEarnings.findMany(unpaid);
    const hold = { reason: "DISPUTE" as const, sourceRef: dispute.id };
    const idsOf = (rows: { id: string }[]) => rows.map((row) => row.id);
    await placeEarningsHolds(prisma, "expert", idsOf(expert), hold);
    await placeEarningsHolds(prisma, "org", idsOf(org), hold);
    await prisma.$transaction((tx) =>
      settleDisputeVerdict(
        tx,
        {
          id: dispute.id,
          disputeId: dispute.disputeId,
          amountPaise: PRICE,
          paymentId: p.paymentId,
          payment: { amountPaise: PRICE, parentPaymentId: null },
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

/** The plan's status, and the sessions of it still on the calendar. */
const standing = async (p: SeededPlan) => {
  const { status } = await prisma.mentorship.findUniqueOrThrow({
    where: { id: p.mentorshipId },
    select: { status: true },
  });
  const placed = await prisma.appointmentOccurrence.count({
    where: {
      appointmentId: p.appointmentId,
      deletedAt: null,
      completionStatus: "SCHEDULED",
    },
  });
  return { status, placed };
};
const coversOf = (p: SeededPlan) =>
  prisma.ledgerTransaction.count({
    where: {
      paymentId: p.paymentId,
      idempotencyKey: { startsWith: "goodwill-covered:" },
    },
  });

describe("goodwill of the whole price", () => {
  const RAILS = ["card", "wallet", "invoice"] as const;

  it.each(
    RAILS.flatMap((rail) =>
      ([0, 1, 2] as const).map((held) => [rail, held] as const),
    ),
  )(
    "on a %s payment ends the plan with %i held: the expert and the organisation keep those sessions' shares, and the ledger balances",
    async (rail, held) => {
      const p = await plan(held, rail);
      const key = `ops:${randomUUID()}`;

      await gives(p, PRICE, key);

      expect((await standing(p)).status).toBe("CANCELLED");
      expect(await refundedPaise(p.paymentId)).toBe(PRICE);
      const after = {
        kept: { expert: held * SPLIT.expert, org: held * SPLIT.org },
        books: await balances(p),
      };
      expect(await kept(p)).toEqual(after.kept);
      expect(after.books).toMatchObject({
        PLATFORM_GOODWILL: held * (PRICE / 4),
        EXPERT_PAYABLE: 0 - held * SPLIT.expert,
        ORG_PAYABLE: 0 - held * SPLIT.org,
        PLATFORM_FEE: 0 - held * SPLIT.fee,
      });
      expect(
        Object.values(after.books).reduce((sum, paise) => sum + paise, 0),
      ).toBe(0);

      // The same request again, then every door that could close the plan once more.
      await gives(p, PRICE, key);
      await expect(gives(p, 100)).rejects.toThrow();
      await CLOSES["the plan's end"](p);
      await CLOSES["a ban"](p);
      expect(await kept(p)).toEqual(after.kept);
      expect(await balances(p)).toEqual(after.books);
      expect(await coversOf(p)).toBe(1);
      expect((await standing(p)).status).toBe("CANCELLED");
    },
  );

  it("given in two parts ends the plan with the second, and leaves the same shares", async () => {
    const p = await plan(1);
    await gives(p, 200_000);
    expect((await standing(p)).status).toBe("APPROVED");
    expect(await kept(p)).toEqual({
      expert: 4 * SPLIT.expert,
      org: 4 * SPLIT.org,
    });
    expect(await coversOf(p)).toBe(0);

    await gives(p, 400_000);

    expect((await standing(p)).status).toBe("CANCELLED");
    expect(await kept(p)).toEqual({ expert: SPLIT.expert, org: SPLIT.org });
  });

  it("after part of what was owed takes back only what that part had left", async () => {
    const p = await plan(1);
    await writer()({
      paymentId: p.paymentId,
      amountPaise: 150_000,
      reason: "ops refund: part of it",
      dedupeKey: `ops:${randomUUID()}`,
      initiatedByUserId: p.host.userId,
      keepSeatIfPartial: true,
      settlesOwedByHand: true,
      purpose: "PART_OF_OWED",
    });

    await gives(p, 450_000);

    expect((await standing(p)).status).toBe("CANCELLED");
    expect(await kept(p)).toEqual({ expert: SPLIT.expert, org: SPLIT.org });
  });

  it("releases a session still to come, and counts none of it as held", async () => {
    const p = await plan(1);
    await prisma.appointmentOccurrence.update({
      where: { id: p.occurrenceIds[1] },
      data: {
        deletedAt: null,
        completionStatus: "SCHEDULED",
        startsAt: new Date(Date.now() + 3 * DAY_MS),
        endsAt: new Date(Date.now() + 3 * DAY_MS + HOUR_MS),
      },
    });
    await gives(p, PRICE);

    expect(await standing(p)).toEqual({ status: "CANCELLED", placed: 0 });
    expect(await kept(p)).toEqual({ expert: SPLIT.expert, org: SPLIT.org });
  });

  it("then a lost chargeback of it takes back the rest, as the chargeback alone does", async () => {
    const close = "a lost chargeback of the whole payment";
    const without = await plan(1);
    await CLOSES[close](without);
    const p = await plan(1);
    await gives(p, PRICE);

    await CLOSES[close](p);

    expect(await kept(without)).toEqual({ expert: 0, org: 0 });
    expect(await kept(p)).toEqual({ expert: 0, org: 0 });
  });

  it("then an outage found in the one session held takes back its share too", async () => {
    const p = await plan(1);
    await gives(p, PRICE);
    expect(await kept(p)).toEqual({ expert: SPLIT.expert, org: SPLIT.org });

    await declareOver(p.hit, p.host.userId);
    await settleOwed(p);

    expect(await kept(p)).toEqual({ expert: 0, org: 0 });
    expect(await refundedPaise(p.paymentId)).toBe(PRICE);
  });
});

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

it("a share already paid out becomes the expert's debt when goodwill returns the whole price", async () => {
  const p = await plan(0);
  const payoutId = await seedCompletedPayout(
    p.host.expertProfileId,
    4 * SPLIT.expert,
  );
  await prisma.expertEarnings.updateMany({
    where: { paymentId: p.paymentId },
    data: { status: "PAID", payoutId, paidAt: new Date() },
  });
  await gives(p, 50_000);
  expect(await clawbacksAgainst(payoutId)).toEqual([]);

  await gives(p, PRICE - 50_000);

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
    [50_000, 500_000].map((goodwill) => [close, goodwill] as const),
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

it.each([
  ["before", 35, 45_000],
  ["after", 3 * 365, 50_000],
])(
  "a sale with GST, %s the credit-note cutoff: goodwill that was owed leaves no cost behind",
  async (_when, daysAgo, cost) => {
    const p = await plan(0, "card", 60_000);
    await prisma.payment.update({
      where: { id: p.paymentId },
      data: { createdAt: new Date(Date.now() - daysAgo * DAY_MS) },
    });
    await gives(p, 50_000);
    expect((await balances(p)).PLATFORM_GOODWILL).toBe(cost);

    await CLOSES["the learner's cancel"](p);

    expect((await balances(p)).PLATFORM_GOODWILL).toBe(0);
  },
);

it("a sale whose earnings were never recorded still earns in full after goodwill, unless the goodwill covered money owed", async () => {
  const [onTop, covered] = [await seeds(2), await seeds(1)];
  await gives(onTop, 50_000);
  // The whole price: the refund closes the plan, and its goodwill covers what that close owes.
  await gives(covered, PRICE);
  // The job reads gateway sales only.
  await prisma.payment.updateMany({
    where: { id: { in: [onTop.paymentId, covered.paymentId] } },
    data: { isMockPayment: false },
  });

  await syncPaymentEarnings();

  const earned = async (p: SeededPlan) =>
    prisma.expertEarnings.count({ where: { paymentId: p.paymentId } });
  expect(await earned(onTop)).toBeGreaterThan(0);
  expect(await earned(covered)).toBe(0);
});

describe("goodwill the bank refuses after a close counted on it", () => {
  /** ₹ of goodwill still on its way at the bank. */
  async function onItsWay(p: SeededPlan, amountPaise: number) {
    const refund = await prisma.refund.create({
      data: {
        paymentId: p.paymentId,
        amountPaise: BigInt(amountPaise),
        status: "PENDING",
        purpose: "GOODWILL",
        reason: "ops refund: sorry",
        refundId: `rfnd_dbtier_${randomUUID()}`,
        dedupeKey: `ops:${randomUUID()}`,
        paymentGateway: "RAZORPAY",
      },
    });
    const payment = await prisma.payment.findUniqueOrThrow({
      where: { id: p.paymentId },
      select: { paymentIntent: true },
    });
    return (status: "failed" | "processed") =>
      handleRefundCreated(
        refund.refundId,
        payment.paymentIntent,
        amountPaise,
        "INR",
        status,
      );
  }
  const owed = async (p: SeededPlan) => {
    const { refundOwedKey, refundOwedPaise } =
      await prisma.payment.findUniqueOrThrow({
        where: { id: p.paymentId },
        select: { refundOwedKey: true, refundOwedPaise: true },
      });
    return { refundOwedKey, refundOwedPaise };
  };
  /** The wait before a refund owed again is over, and the sweep runs. */
  async function resend(p: SeededPlan) {
    await prisma.payment.update({
      where: { id: p.paymentId },
      data: { refundOwedNextAt: null },
    });
    await sweepOwed(p.paymentId);
  }
  const NOTHING = { refundOwedKey: null, refundOwedPaise: null };

  it.each(
    ["the learner's cancel", "the plan's end"].flatMap((close) =>
      (
        [
          [50_000, 0, 50_000],
          [200_000, 1, 50_000],
          [600_000, 0, 600_000],
        ] as const
      ).map((row) => [close, ...row] as const),
    ),
  )(
    "%s after %i paise, %i held: the %i that stood in for money owed is owed again, and sent once",
    async (close, goodwill, held, again) => {
      const without = await plan(held);
      await CLOSES[close](without);
      const p = await plan(held);
      const bank = await onItsWay(p, goodwill);
      await CLOSES[close](p);

      await bank("failed");
      await bank("failed");

      expect(await owed(p)).toEqual({
        refundOwedKey: expect.stringMatching(/^goodwill-owed:/),
        refundOwedPaise: again,
      });
      await resend(p);
      await resend(p);
      expect(await owed(p)).toEqual(NOTHING);
      expect(await refundedPaise(p.paymentId)).toBe(
        await refundedPaise(without.paymentId),
      );
      expect(await kept(p)).toEqual(await kept(without));
      expect((await balances(p)).PLATFORM_GOODWILL).toBe(0);
    },
  );

  it("goodwill that stood in for nothing owes nothing when it fails", async () => {
    const p = await plan(2);
    const bank = await onItsWay(p, 50_000);
    await CLOSES["the learner's cancel"](p);

    await bank("failed");

    expect(await owed(p)).toEqual(NOTHING);
  });

  it("the bank sends it after all: nothing is owed any more", async () => {
    const p = await plan(0);
    const bank = await onItsWay(p, 50_000);
    await CLOSES["the learner's cancel"](p);
    await bank("failed");

    await bank("processed");

    expect(await owed(p)).toEqual(NOTHING);
    await resend(p);
    expect(await refundedPaise(p.paymentId)).toBe(PRICE);
    expect(await kept(p)).toEqual({ expert: 0, org: 0 });
  });

  it("a second refusal while the first debt is being sent goes to a person, never onto a marker its refund clears", async () => {
    const p = await plan(1);
    const [first, second] = [
      await onItsWay(p, PRICE / 2),
      await onItsWay(p, PRICE / 2),
    ];
    await CLOSES["the learner's cancel"](p);
    await first("failed");
    const debt = await owed(p);
    expect(debt.refundOwedPaise).toBe(PRICE / 4);
    await prisma.refund.create({
      data: {
        paymentId: p.paymentId,
        amountPaise: BigInt(PRICE / 4),
        status: "PENDING",
        purpose: "GOODWILL",
        refundId: `rfnd_dbtier_${randomUUID()}`,
        dedupeKey: debt.refundOwedKey,
        paymentGateway: "RAZORPAY",
      },
    });

    await second("failed");

    expect(await owed(p)).toEqual(debt);
    expect(
      await prisma.systemEvent.count({
        where: {
          message: { contains: p.paymentId },
          AND: { message: { contains: "₹3000.00" } },
        },
      }),
    ).toBe(1);
  });

  describe("₹500 owed again, paid by hand", () => {
    async function refused() {
      const p = await plan(1);
      const bank = await onItsWay(p, 200_000);
      await CLOSES["the learner's cancel"](p);
      await bank("failed");
      return p;
    }
    const byHand = (p: SeededPlan, amountPaise: number) =>
      writer()({
        paymentId: p.paymentId,
        amountPaise,
        reason: "ops refund: the refused part",
        dedupeKey: `ops:${randomUUID()}`,
        initiatedByUserId: p.host.userId,
        settlesOwedByHand: true,
        purpose: "PART_OF_OWED",
      });

    it("sends the same money, and no share moves twice", async () => {
      const without = await plan(1);
      await CLOSES["the learner's cancel"](without);
      const p = await refused();

      await byHand(p, 50_000);

      expect(await owed(p)).toEqual(NOTHING);
      expect(await refundedPaise(p.paymentId)).toBe(
        await refundedPaise(without.paymentId),
      );
      expect(await kept(p)).toEqual(await kept(without));
    });

    it("never goes out in one refund with more", async () => {
      const p = await refused();
      const before = await kept(p);

      await expect(byHand(p, 100_000)).rejects.toMatchObject({
        code: "GOODWILL_OWED_FIRST",
        message: expect.stringContaining("₹500.00"),
      });

      expect((await owed(p)).refundOwedPaise).toBe(50_000);
      expect(await kept(p)).toEqual(before);
    });

    it("a part of it that fails too goes back onto the same debt", async () => {
      const p = await refused();
      const part = await byHand(p, 20_000);
      expect((await owed(p)).refundOwedPaise).toBe(30_000);
      await prisma.refund.update({
        where: { id: part.refundId },
        data: { status: "PENDING", cascadedAt: null },
      });

      await failRefund(part.refundId, (tx) =>
        tx.refund.updateMany({
          where: { id: part.refundId, status: "PENDING" },
          data: { status: "FAILED", failedAt: new Date() },
        }),
      );

      expect((await owed(p)).refundOwedPaise).toBe(50_000);
    });
  });

  it("the close's own refund is still owed: a person is asked to send the rest", async () => {
    const p = await plan(0);
    const bank = await onItsWay(p, 50_000);
    refundDoor.refundBookingPayment.mockRejectedValue(new Error("down"));
    await CLOSES["the learner's cancel"](p);
    const before = await owed(p);
    expect(before.refundOwedPaise).toBe(PRICE - 50_000);

    await bank("failed");

    expect(await owed(p)).toEqual(before);
    expect(
      await prisma.systemEvent.count({
        where: {
          message: { contains: p.paymentId },
          AND: { message: { contains: "₹500.00" } },
        },
      }),
    ).toBe(1);
  });

  it("the refusal and the cancel at the same moment leave the learner whole", async () => {
    const p = await plan(0);
    const bank = await onItsWay(p, 50_000);

    await Promise.allSettled([
      CLOSES["the learner's cancel"](p),
      bank("failed"),
    ]);
    if ((await refundedPaise(p.paymentId)) === 0) {
      await CLOSES["the learner's cancel"](p);
    }
    await resend(p);
    await resend(p);

    expect(await refundedPaise(p.paymentId)).toBe(PRICE);
    expect(await kept(p)).toEqual({ expert: 0, org: 0 });
  });
});
