/**
 * An expert's absence ruled by an operator after the plan closed counting the
 * session as held, on real Postgres: the ₹6,000 plan of 4 is refunded that
 * session's ₹1,500 once, under the session's own key, less what already went
 * back for it, and the reversal comes off the expert's earning, clawed back
 * from a payout already paid. The strike and both notices land; a second ruling
 * and the settlement sweep move nothing more. A ruling corrected to held and
 * made again after the plan closed still refunds the session, with no second
 * strike. A refund naming the session still in flight holds the debt until it
 * settles: failed, the ₹1,500 is paid once; succeeded, nothing more. One that
 * paid part of the share leaves the rest owed across a failed drive and its
 * retry, and a hand refund by name that settled part of the marker is never
 * taken off it twice. A plan paid wholly in referral credit goes to an
 * operator's credit return.
 */
jest.mock("../../../lib/novu", () =>
  jest.requireActual("../../fixtures/noop-module").noopModule(),
);
jest.mock("../../../lib/novu/stage-then-attempt", () =>
  jest.requireActual("./harness-edges").noFlushMock(),
);
// React Email's renderer needs ESM dynamic import, which jest lacks; the staged row is what is pinned.
jest.mock("../../../lib/email/render", () => ({
  __esModule: true,
  renderEmail: async () => ({ html: "<p>rendered</p>", text: "rendered" }),
}));
// The reviewed notice is not this suite's subject, and its renderer needs --experimental-vm-modules under Jest.
jest.mock("../../../lib/booking/outcome-notices", () => ({
  ...jest.requireActual("../../../lib/booking/outcome-notices"),
  prepareReviewedOutcomeNotices: async () => null,
}));

import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import prisma from "../../../lib/prisma";
import {
  planEndRefundKey,
  settleCancelledSessions,
} from "../../../scripts/appointments/settle-cancelled-sessions";
import {
  confirmSessionOutcome,
  overturnSessionOutcome,
} from "../../../lib/backoffice/session-outcomes";
import {
  applyRefundCascade,
  RefundGatewayError,
} from "../../../lib/payments/operations/refund";
import { postLedgerTxn } from "../../../lib/payments/ledger/post";
import { expertAbsentRefundKey } from "../../../lib/booking/expert-absent-refund";
import {
  driveRefundOwed,
  markerFromRow,
  REFUND_OWED_SELECT,
  settleOwedByHand,
} from "../../../lib/payments/operations/refund-owed";
import { readRefundNeedsHuman } from "../../../lib/backoffice/needs-human";
import { refundDoor } from "./harness-edges";
import { refundOnRows } from "./harness-refunds";
import { HOUR_MS, seedConsultee } from "./harness";
import { settledRoomWithStay } from "./harness-verdicts";
import {
  planAfter,
  seedLivePlan,
  toldBothOnce,
  type LivePlan,
} from "./harness-plan-sessions";

const hoursAgo = (hours: number) =>
  new Date(Math.floor((Date.now() - hours * HOUR_MS) / HOUR_MS) * HOUR_MS);

/** The rail writes real Refund rows; with `cascade` it also runs the refund's cascade, as the inline settle does. */
const rail = { cascade: false };
beforeEach(() => {
  rail.cascade = false;
  refundDoor.refundBookingPayment.mockReset();
  refundDoor.refundBookingPayment.mockImplementation(
    async (args: {
      paymentId: string;
      amountPaise?: number;
      dedupeKey?: string;
      reason: string;
    }) => {
      const refund = await refundOnRows(args);
      if (rail.cascade) {
        await prisma.$transaction(
          (tx) =>
            applyRefundCascade(tx, {
              paymentId: args.paymentId,
              refundId: refund.refundId,
              amountPaise: refund.amountRefundedPaise,
              reason: args.reason,
              initiatedByUserId: null,
            }),
          { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
        );
      }
      return refund;
    },
  );
});

/** An operator's expert-absent ruling through the Set outcome door. */
const ruleAbsent = async (occurrenceId: string) =>
  overturnSessionOutcome({
    occurrenceId,
    outcome: "HOST_ABSENT",
    actorUserId: (await seedConsultee()).userId,
  });

/** The operator's Confirm of the same session; a confirmed one answers SESSION_MOVED and changes nothing. */
const confirmAbsent = async (occurrenceId: string) => {
  const confirmed = await prisma
    .$transaction((tx) =>
      confirmSessionOutcome(tx, { occurrenceId, outcome: "HOST_ABSENT" }),
    )
    .catch(() => null);
  await confirmed?.afterCommit?.();
};

/** Every refund on the plan's payment, by key. */
const refundsOf = async (plan: LivePlan) =>
  (
    await prisma.refund.findMany({
      where: { paymentId: plan.paymentId },
      select: { dedupeKey: true, amountPaise: true },
      orderBy: { createdAt: "asc" },
    })
  ).map((r) => `${r.dedupeKey}=${Number(r.amountPaise)}`);

/** The learner's bell, title and body. */
async function learnerBell(plan: LivePlan) {
  const bell = await prisma.notificationOutbox.findFirstOrThrow({
    where: {
      entityRef: `appointment:${plan.appointmentId}`,
      workflowId: "general-announcement",
      recipients: { has: plan.learner.userId },
    },
    select: { payload: true },
  });
  const payload = bell.payload as { title: string; content: string };
  return `${payload.title} ${payload.content}`;
}

/**
 * A ₹6,000 plan of 4: sessions 1 to 3 held, session 4 the expert missed. The
 * plan closed counting session 4 as held: a cancel while it waited for review
 * (`UNVERIFIED`), or plan end after it was recorded held.
 */
async function seedClosedPlan(close: "CANCELLED" | "COMPLETED", starts = 4) {
  const plan = await seedLivePlan(
    [24 * 21, 24 * 14, 24 * 7, 52].slice(4 - starts).map(hoursAgo),
  );
  const missed = plan.occurrenceIds[starts - 1];
  await prisma.appointmentOccurrence.updateMany({
    where: { id: { in: plan.occurrenceIds.filter((id) => id !== missed) } },
    data: { completionStatus: "COMPLETED", outcome: "HELD" },
  });
  await prisma.appointmentOccurrence.update({
    where: { id: missed },
    data:
      close === "CANCELLED"
        ? {
            completionStatus: "UNVERIFIED",
            outcome: "INCONCLUSIVE",
            outcomeAt: hoursAgo(49),
          }
        : { completionStatus: "COMPLETED", outcome: "HELD" },
  });
  await prisma.mentorship.update({
    where: { id: plan.mentorshipId },
    data: {
      status: close,
      sessionsTotal: 4,
      ...(close === "CANCELLED" ? { cancelledAt: hoursAgo(24) } : {}),
    },
  });
  return { plan, missed, key: expertAbsentRefundKey(missed, plan.paymentId) };
}

const LATE_REFUND_LINE =
  /Your plan has ended, so we'll refund this session instead/;
const NOTHING_LEFT_LINE =
  /Any part of this session's price that hasn't already been returned/;

describe("a late ruling on a plan the learner cancelled while the session waited for review", () => {
  it("refunds ₹1,500 once, strikes once and tells both; a second ruling and the sweep move nothing more", async () => {
    const { plan, missed, key } = await seedClosedPlan("CANCELLED");

    await ruleAbsent(missed);

    expect(await refundsOf(plan)).toEqual([`${key}=150000`]);
    expect(await planAfter(plan)).toEqual({
      extendedDays: 0,
      dropped: 0,
      strikes: ["CONSULTANT_NO_SHOW"],
      ...toldBothOnce(plan, "PLAN_SESSION_MISSED"),
    });
    expect(await learnerBell(plan)).toMatch(LATE_REFUND_LINE);
    expect(
      await prisma.mentorship.findUniqueOrThrow({
        where: { id: plan.mentorshipId },
        select: { status: true },
      }),
    ).toEqual({ status: "CANCELLED" });

    await ruleAbsent(missed);
    await confirmAbsent(missed);
    await settleCancelledSessions();

    expect(await refundsOf(plan)).toEqual([`${key}=150000`]);
    expect(await planAfter(plan)).toMatchObject({
      strikes: ["CONSULTANT_NO_SHOW"],
      ...toldBothOnce(plan, "PLAN_SESSION_MISSED"),
    });
    expect(
      await prisma.payment.findUniqueOrThrow({
        where: { id: plan.paymentId },
        select: { refundOwedKey: true },
      }),
    ).toEqual({ refundOwedKey: null });
  });

  it("owes nothing more when the session was already refunded by name", async () => {
    const { plan, missed } = await seedClosedPlan("CANCELLED");
    await refundOnRows({
      paymentId: plan.paymentId,
      amountPaise: 150_000,
      dedupeKey: `occ:${missed}:pay:${plan.paymentId}`,
    });

    await ruleAbsent(missed);

    expect(await refundsOf(plan)).toEqual([
      `occ:${missed}:pay:${plan.paymentId}=150000`,
    ]);
    expect(await planAfter(plan)).toMatchObject({
      strikes: ["CONSULTANT_NO_SHOW"],
    });
    expect(await learnerBell(plan)).toMatch(NOTHING_LEFT_LINE);
  });
});

describe("a late ruling on a completed plan, on a session recorded held", () => {
  it("refunds ₹1,500 once under the session's own key, and the completed-plan sweep pays nothing more", async () => {
    const { plan, missed, key } = await seedClosedPlan("COMPLETED");

    await ruleAbsent(missed);
    await settleCancelledSessions();
    await ruleAbsent(missed);

    expect(await refundsOf(plan)).toEqual([`${key}=150000`]);
    expect(await planAfter(plan)).toMatchObject({
      extendedDays: 0,
      strikes: ["CONSULTANT_NO_SHOW"],
      ...toldBothOnce(plan, "PLAN_SESSION_MISSED"),
    });
  });

  it("still refunds exactly ₹1,500 for the session when plan end already refunded an unplaced one under the plan-end key", async () => {
    // Three sessions placed of four: plan end refunded the fourth, never placed.
    const { plan, missed, key } = await seedClosedPlan("COMPLETED", 3);
    const planEnd = planEndRefundKey(plan.mentorshipId, plan.paymentId);
    await refundOnRows({
      paymentId: plan.paymentId,
      amountPaise: 150_000,
      dedupeKey: planEnd,
    });

    await ruleAbsent(missed);
    await settleCancelledSessions();

    expect(await refundsOf(plan)).toEqual([
      `${planEnd}=150000`,
      `${key}=150000`,
    ]);
  });

  it("owes nothing when a lost dispute took the whole payment back", async () => {
    const { plan, missed } = await seedClosedPlan("COMPLETED");
    await prisma.dispute.create({
      data: {
        paymentId: plan.paymentId,
        amountPaise: BigInt(600_000),
        deductedAmountPaise: BigInt(600_000),
        reason: "fraudulent",
        status: "LOST",
        disputeId: `disp_dbtier_${randomUUID()}`,
        paymentGateway: "RAZORPAY",
      },
    });

    await ruleAbsent(missed);
    await settleCancelledSessions();

    expect(await refundsOf(plan)).toEqual([]);
    expect(await planAfter(plan)).toMatchObject({
      strikes: ["CONSULTANT_NO_SHOW"],
    });
    expect(await learnerBell(plan)).toMatch(NOTHING_LEFT_LINE);
  });
});

describe("the expert's side of a late refund", () => {
  /** The plan's booking journal, and the expert's whole ₹4,800 share already paid out in a completed payout. */
  async function payOutExpertShare(plan: LivePlan) {
    const expertProfileId = plan.host.expertProfileId;
    await postLedgerTxn(prisma, {
      idempotencyKey: `booking:${plan.paymentId}`,
      kind: "BOOKING",
      paymentId: plan.paymentId,
      postings: [
        {
          account: { kind: "GATEWAY_CLEARING" },
          direction: "DEBIT",
          amountPaise: 600_000,
        },
        {
          account: { kind: "PLATFORM_FEE" },
          direction: "CREDIT",
          amountPaise: 120_000,
        },
        {
          account: { kind: "EXPERT_PAYABLE", expertProfileId },
          direction: "CREDIT",
          amountPaise: 480_000,
        },
      ],
    });
    const payout = await prisma.expertPayout.create({
      data: {
        expertProfileId,
        provider: "RAZORPAY",
        providerPayoutId: `pout_dbtier_${randomUUID()}`,
        amountPaise: BigInt(480_000),
        netAmountPaise: BigInt(480_000),
        status: "COMPLETED",
        method: "BANK_TRANSFER",
        idempotencyKey: `payout_dbtier_${randomUUID()}`,
        processedAt: new Date(),
      },
      select: { id: true },
    });
    await postLedgerTxn(prisma, {
      idempotencyKey: `payout:${payout.id}`,
      kind: "PAYOUT",
      payoutId: payout.id,
      postings: [
        {
          account: { kind: "EXPERT_PAYABLE", expertProfileId },
          direction: "DEBIT",
          amountPaise: 480_000,
        },
        {
          account: { kind: "CASH" },
          direction: "CREDIT",
          amountPaise: 480_000,
        },
      ],
    });
    await prisma.expertEarnings.create({
      data: {
        expertProfileId,
        paymentId: plan.paymentId,
        payoutId: payout.id,
        grossAmountPaise: BigInt(600_000),
        platformFeePaise: BigInt(120_000),
        expertSharePaise: BigInt(480_000),
        cycleOrdinal: 0,
        status: "PAID",
        paidAt: new Date(),
      },
    });
    return payout.id;
  }

  it("the ₹1,500 refund takes the expert's ₹1,200 share back from the payout that paid it", async () => {
    const { plan, missed, key } = await seedClosedPlan("CANCELLED");
    const payoutId = await payOutExpertShare(plan);
    rail.cascade = true;

    await ruleAbsent(missed);

    expect(await refundsOf(plan)).toEqual([`${key}=150000`]);
    const refund = await prisma.refund.findUniqueOrThrow({
      where: { dedupeKey: key },
      select: { id: true },
    });
    const payout = await prisma.expertPayout.findUniqueOrThrow({
      where: { id: payoutId },
      select: { clawbackAmountPaise: true },
    });
    expect(Number(payout.clawbackAmountPaise)).toBe(120_000);
    expect(
      await prisma.ledgerTransaction.count({
        where: { idempotencyKey: `clawback:${refund.id}:${payoutId}` },
      }),
    ).toBe(1);
  });
});

/** Every refund on the plan's payment, by key and status. */
const refundRowsOf = async (plan: LivePlan) =>
  (
    await prisma.refund.findMany({
      where: { paymentId: plan.paymentId },
      select: { dedupeKey: true, amountPaise: true, status: true },
      orderBy: { createdAt: "asc" },
    })
  ).map((r) => `${r.dedupeKey}=${Number(r.amountPaise)}:${r.status}`);

/** The retry sweep's next drive of whatever the payment owes. */
async function redrive(plan: LivePlan) {
  const row = await prisma.payment.findUniqueOrThrow({
    where: { id: plan.paymentId },
    select: REFUND_OWED_SELECT,
  });
  const marker = markerFromRow(row);
  return marker ? driveRefundOwed(marker) : null;
}

describe("a ruling corrected to held, then made again after the plan closed", () => {
  it("refunds ₹1,500 once with no second strike, and tells the learner the session is refunded", async () => {
    // Session 4 missed and confirmed while the plan was live: strike, 7 days, both told.
    const plan = await seedLivePlan(
      [24 * 21, 24 * 14, 24 * 7, 52].map(hoursAgo),
    );
    const missed = plan.occurrenceIds[3];
    await prisma.appointmentOccurrence.updateMany({
      where: { id: { in: plan.occurrenceIds.slice(0, 3) } },
      data: { completionStatus: "COMPLETED", outcome: "HELD" },
    });
    await prisma.appointmentOccurrence.update({
      where: { id: missed },
      data: {
        completionStatus: "VOIDED",
        outcome: "HOST_ABSENT",
        outcomeAt: hoursAgo(49),
        voidedAt: hoursAgo(49),
      },
    });
    await settledRoomWithStay(missed, plan.learner.userId, hoursAgo(50));
    await confirmAbsent(missed);
    // Corrected to held, then the plan ends counting it delivered.
    await overturnSessionOutcome({
      occurrenceId: missed,
      outcome: "HELD",
      actorUserId: (await seedConsultee()).userId,
    });
    await prisma.mentorship.update({
      where: { id: plan.mentorshipId },
      data: { planEndsAt: new Date(Date.now() - 60_000) },
    });
    await settleCancelledSessions();
    expect(
      await prisma.mentorship.findUniqueOrThrow({
        where: { id: plan.mentorshipId },
        select: { status: true },
      }),
    ).toEqual({ status: "COMPLETED" });
    expect(await refundsOf(plan)).toEqual([]);
    const key = expertAbsentRefundKey(missed, plan.paymentId);

    await ruleAbsent(missed);
    await ruleAbsent(missed);
    await settleCancelledSessions();

    expect(await refundsOf(plan)).toEqual([`${key}=150000`]);
    expect((await planAfter(plan)).strikes).toEqual(["CONSULTANT_NO_SHOW"]);
    const bells = await prisma.notificationOutbox.findMany({
      where: {
        entityRef: `appointment:${plan.appointmentId}`,
        workflowId: "general-announcement",
      },
      select: { recipients: true },
    });
    expect(bells.flatMap((b) => b.recipients).sort()).toEqual(
      [plan.host.userId, plan.learner.userId, plan.learner.userId].sort(),
    );
    const learnerBells = await prisma.notificationOutbox.findMany({
      where: {
        entityRef: `appointment:${plan.appointmentId}`,
        workflowId: "general-announcement",
        recipients: { has: plan.learner.userId },
      },
      orderBy: { createdAt: "asc" },
      select: { payload: true },
    });
    const latest = learnerBells.at(-1)?.payload as { content: string };
    expect(latest.content).toMatch(LATE_REFUND_LINE);
  });
});

describe("a refund naming the session still in flight when the late ruling lands", () => {
  async function seedInFlight() {
    const { plan, missed, key } = await seedClosedPlan("CANCELLED");
    const named = `occ:${missed}:pay:${plan.paymentId}`;
    const inFlight = await prisma.refund.create({
      data: {
        paymentId: plan.paymentId,
        amountPaise: BigInt(150_000),
        status: "PENDING",
        refundId: `rfnd_pending_${randomUUID()}`,
        dedupeKey: named,
        paymentGateway: "RAZORPAY",
      },
    });
    await ruleAbsent(missed);
    // The debt waits on the payment; nothing is paid while the named refund is in flight.
    expect(
      await prisma.payment.findUniqueOrThrow({
        where: { id: plan.paymentId },
        select: { refundOwedKey: true },
      }),
    ).toEqual({ refundOwedKey: key });
    expect(await refundRowsOf(plan)).toEqual([`${named}=150000:PENDING`]);
    expect(await redrive(plan)).toMatchObject({
      kind: "blocked",
      by: "session-refund-pending",
    });
    return { plan, missed, key, named, inFlight };
  }

  it("pays ₹1,500 once when that refund fails", async () => {
    const { plan, key, named, inFlight } = await seedInFlight();
    await prisma.refund.update({
      where: { id: inFlight.id },
      data: { status: "FAILED" },
    });

    await redrive(plan);
    await redrive(plan);
    await settleCancelledSessions();

    expect(await refundRowsOf(plan)).toEqual([
      `${named}=150000:FAILED`,
      `${key}=150000:SUCCEEDED`,
    ]);
  });

  it("pays nothing more when that refund succeeds", async () => {
    const { plan, named, inFlight } = await seedInFlight();
    await prisma.refund.update({
      where: { id: inFlight.id },
      data: { status: "SUCCEEDED" },
    });

    expect(await redrive(plan)).toMatchObject({ kind: "settled" });
    await settleCancelledSessions();

    expect(await refundRowsOf(plan)).toEqual([`${named}=150000:SUCCEEDED`]);
    expect(
      await prisma.payment.findUniqueOrThrow({
        where: { id: plan.paymentId },
        select: { refundOwedKey: true },
      }),
    ).toEqual({ refundOwedKey: null });
  });
});

describe("a refund by name that paid part of the session's share", () => {
  it("pays the ₹1,000 still missing once, even when the first attempt fails at the gateway", async () => {
    // An incident refund capped by the balance paid ₹500 of the ₹1,500 share.
    const { plan, missed, key } = await seedClosedPlan("CANCELLED");
    const named = `occ:${missed}:pay:${plan.paymentId}`;
    await refundOnRows({
      paymentId: plan.paymentId,
      amountPaise: 50_000,
      dedupeKey: named,
    });
    refundDoor.refundBookingPayment.mockImplementationOnce(async () => {
      throw new RefundGatewayError(
        "gateway unavailable",
        "GATEWAY_ERROR",
        "rf_dbtier",
      );
    });

    await ruleAbsent(missed);
    expect(await refundRowsOf(plan)).toEqual([`${named}=50000:SUCCEEDED`]);
    await redrive(plan);
    await redrive(plan);

    expect(await refundRowsOf(plan)).toEqual([
      `${named}=50000:SUCCEEDED`,
      `${key}=100000:SUCCEEDED`,
    ]);
  });
});

describe("a hand refund naming the session settles part of the late ruling's refund", () => {
  /** An operator's refund under the session's `occ:` key that settles the owed refund by hand, as the admin refund door does. */
  async function handRefundByName(
    plan: LivePlan,
    missed: string,
    paise: number,
  ) {
    await prisma.$transaction(async (tx) => {
      const settledOwed = await settleOwedByHand(tx, plan.paymentId, {
        kind: "amount",
        handPaise: paise,
        refundableBeforePaise: 600_000,
      });
      await tx.refund.create({
        data: {
          paymentId: plan.paymentId,
          amountPaise: BigInt(paise),
          status: "SUCCEEDED",
          refundId: `rfnd_hand_${randomUUID()}`,
          dedupeKey: `occ:${missed}:pay:${plan.paymentId}`,
          paymentGateway: "RAZORPAY",
          metadata: settledOwed ? { settledOwed } : {},
        },
      });
    });
  }

  const failOnce = () =>
    refundDoor.refundBookingPayment.mockImplementationOnce(async () => {
      throw new RefundGatewayError(
        "gateway unavailable",
        "GATEWAY_ERROR",
        "rf_dbtier",
      );
    });

  const returnedPaise = async (plan: LivePlan) =>
    (
      await prisma.refund.findMany({
        where: { paymentId: plan.paymentId, status: "SUCCEEDED" },
        select: { amountPaise: true },
      })
    ).reduce((sum, r) => sum + Number(r.amountPaise), 0);

  it("returns ₹1,500 in total: the hand ₹500 is taken off the marker once, not again on the retry", async () => {
    const { plan, missed, key } = await seedClosedPlan("CANCELLED");
    failOnce();
    await ruleAbsent(missed);
    await handRefundByName(plan, missed, 50_000);

    await redrive(plan);
    await redrive(plan);

    expect(await refundRowsOf(plan)).toEqual([
      `occ:${missed}:pay:${plan.paymentId}=50000:SUCCEEDED`,
      `${key}=100000:SUCCEEDED`,
    ]);
    expect(await returnedPaise(plan)).toBe(150_000);
  });

  it("returns ₹1,500 in total with an incident refund by name before the ruling and a hand refund by name after it", async () => {
    const { plan, missed, key } = await seedClosedPlan("CANCELLED");
    const incident = `incident:${randomUUID()}:${missed}:${plan.learner.userId}`;
    await refundOnRows({
      paymentId: plan.paymentId,
      amountPaise: 30_000,
      dedupeKey: incident,
    });
    failOnce();
    await ruleAbsent(missed);
    await handRefundByName(plan, missed, 50_000);

    await redrive(plan);
    await redrive(plan);

    expect(await refundRowsOf(plan)).toEqual([
      `${incident}=30000:SUCCEEDED`,
      `occ:${missed}:pay:${plan.paymentId}=50000:SUCCEEDED`,
      `${key}=70000:SUCCEEDED`,
    ]);
    expect(await returnedPaise(plan)).toBe(150_000);
  });
});

describe("a late ruling on a plan paid wholly in referral credit", () => {
  it("queues the session's credit for an operator's return instead of returning nothing", async () => {
    const { plan, missed } = await seedClosedPlan("CANCELLED");
    // A legacy credit-only payment: no cash, ₹6,000 of referral credit spent.
    await prisma.$transaction(async (tx) => {
      await tx.paymentLeg.deleteMany({ where: { paymentId: plan.paymentId } });
      await tx.payment.update({
        where: { id: plan.paymentId },
        data: {
          amountPaise: BigInt(0),
          originalAmountPaise: BigInt(0),
          paymentIntent: `free_dbtier_${randomUUID()}`,
        },
      });
    });
    const credit = await prisma.referralCredit.create({
      data: {
        userId: plan.learner.userId,
        amountPaise: BigInt(600_000),
        usedAmountPaise: BigInt(600_000),
        remainingAmountPaise: BigInt(0),
        source: "REFEREE_BONUS",
        state: "VESTED",
        vestedAt: new Date(),
        usedAt: new Date(),
        expiresAt: new Date(Date.now() + 90 * 24 * HOUR_MS),
        idempotencyKey: `dbtier-credit:${randomUUID()}`,
      },
    });
    await prisma.referralCreditUsage.create({
      data: {
        creditId: credit.id,
        paymentId: plan.paymentId,
        amountPaise: BigInt(600_000),
        originalAmountPaise: BigInt(600_000),
      },
    });

    await ruleAbsent(missed);
    await ruleAbsent(missed);

    expect(await refundsOf(plan)).toEqual([]);
    const queued = (await readRefundNeedsHuman()).filter(
      (item) => item.paymentId === plan.paymentId && item.kind === "credit",
    );
    expect(queued).toHaveLength(1);
    expect(await learnerBell(plan)).toMatch(LATE_REFUND_LINE);
  });
});
