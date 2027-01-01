/**
 * Session credits returned to a credit-funded class seat in stages, on real
 * Postgres: the return that gives back the last consumed credit counts as a
 * whole restoration, so the seat and its recording access end exactly as a
 * single return of every session ends them; an earlier stage keeps both. A
 * plan's weekly tranches give back the returned credit's expert share from the
 * unpaid weeks first, so a paid week is clawed back only once those run out.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { HOUR_MS, seedLearner, seedHost } from "./harness";
import { seedClassUnderWay, seatClassBuyer } from "./harness-class-series";
import { seedSeatBuyer } from "./harness-seats";

vi.mock("../../../lib/novu/service", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module")>(
      "../../fixtures/noop-module",
    )
  ).noopModule(),
);
vi.mock("../../../lib/email/render", async () =>
  (
    await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
  ).renderedEmailMock(),
);
const mockRevokeSeat = vi.hoisted(() =>
  vi.fn(async (..._a: unknown[]) => undefined),
);
vi.mock("../../../lib/stream/access-revocation", async () => ({
  ...(await vi.importActual<
    typeof import("../../../lib/stream/access-revocation")
  >("../../../lib/stream/access-revocation")),
  revokeRefundedSeatAccess: (...a: unknown[]) => mockRevokeSeat(...a),
}));

import { getEventAttendeeIds } from "../../../lib/stream/recording-utils";
import { isFullyRefundedPurchase } from "../../../lib/payments/utils/refund-balance";
import { postLedgerTxn, type Posting } from "../../../lib/payments/ledger/post";
import { checkPayoutEligibility } from "../../../lib/payments/payouts/payout-service";
import {
  balancePaise,
  clawback,
  clawbacksAgainst,
  seedCompletedPayout,
  tdsReversedPaise,
} from "./harness-payouts";
import { earningsGrossPaise } from "../../../lib/payments/payouts/expert-tds";
import { prorate } from "../../../lib/payments/utils/money";

// The database tier stubs the refund doors; this suite drives the real ones.
const { refundBookingPayment, restoreSessionCredits } = (await vi.importActual<
  typeof import("../../../lib/payments/operations/booking-refund")
>(
  "../../../lib/payments/operations/booking-refund",
)) as typeof import("../../../lib/payments/operations/booking-refund");

const DAY_MS = 24 * HOUR_MS;
const CREDIT = 120_000;

/**
 * A `free_` payment of `credit` paise of referral credit bought twenty days ago,
 * with its usage row; `expired` lets the credit lapse yesterday, and `taxPaise`
 * of the credit is GST.
 */
async function creditPayment(
  userId: string,
  appointmentId: string,
  credit: number,
  expired = false,
  taxPaise = 0,
) {
  const boughtAt = new Date(Date.now() - 20 * DAY_MS);
  const payment = await prisma.payment.create({
    data: {
      amountPaise: BigInt(0),
      originalAmountPaise: BigInt(credit - taxPaise),
      taxAmountPaise: BigInt(taxPaise),
      paymentMethod: "NONE",
      paymentIntent: `free_${Date.now()}_${randomUUID().slice(0, 8)}`,
      paymentGateway: "RAZORPAY",
      paymentStatus: "SUCCEEDED",
      userId,
      appointmentId,
      isMockPayment: true,
      createdAt: boughtAt,
      legs: {
        create: [{ source: "REFERRAL_CREDIT", amountPaise: BigInt(credit) }],
      },
    },
    select: { id: true },
  });
  const row = await prisma.referralCredit.create({
    data: {
      userId,
      amountPaise: BigInt(credit),
      source: "COMPENSATION",
      usedAmountPaise: BigInt(credit),
      remainingAmountPaise: BigInt(0),
      expiresAt: new Date(Date.now() + (expired ? -1 : 300) * DAY_MS),
      state: "VESTED",
      vestedAt: boughtAt,
    },
    select: { id: true },
  });
  await prisma.referralCreditUsage.create({
    data: {
      creditId: row.id,
      paymentId: payment.id,
      amountPaise: BigInt(credit),
      originalAmountPaise: BigInt(credit),
      createdAt: boughtAt,
    },
    select: { id: true },
  });
  return { paymentId: payment.id, boughtAt };
}

/**
 * A class of `sessions` whose first `delivered` were held and the rest cancelled
 * by the host, and a seat bought with `credit` paise of referral credit (by
 * default four sessions and ₹1,200, none delivered).
 */
async function seedCreditSeat(
  shape: {
    credit?: number;
    sessions?: number;
    delivered?: number;
    expired?: boolean;
    taxPaise?: number;
  } = {},
) {
  const { credit = CREDIT, sessions = 4, delivered = 0 } = shape;
  const host = await seedHost();
  const cls = await seedClassUnderWay(host, {
    price: credit,
    sessions,
    delivered,
  });
  await prisma.appointmentOccurrence.updateMany({
    where: { appointmentId: cls.appointmentId, completionStatus: "SCHEDULED" },
    data: {
      completionStatus: "CANCELLED",
      hostCancelledAt: new Date(Date.now() - DAY_MS),
    },
  });
  const buyer = await seedSeatBuyer();
  const { paymentId, boughtAt } = await creditPayment(
    buyer.userId,
    cls.appointmentId,
    credit,
    shape.expired,
    shape.taxPaise,
  );
  const seat = await prisma.appointmentParticipant.create({
    data: {
      appointmentId: cls.appointmentId,
      userId: buyer.userId,
      role: "LEARNER",
      status: "CONFIRMED",
      paymentId,
      sessionsPurchased: sessions,
      sessionsSold: Array.from({ length: sessions }, (_, i) => i + 1),
      createdAt: boughtAt,
    },
    select: { id: true },
  });
  return {
    classId: cls.classId,
    appointmentId: cls.appointmentId,
    paymentId,
    userId: buyer.userId,
    seatId: seat.id,
    expertProfileId: host.expertProfileId,
  };
}

type Seeded = Awaited<ReturnType<typeof seedCreditSeat>>;

const returnSessions = (s: Seeded, sessions: number, dedupeKey: string) =>
  restoreSessionCredits({
    paymentId: s.paymentId,
    sessions,
    reason: "host cancelled sessions",
    initiatedByUserId: null,
    dedupeKey,
  });

/** What the recording and calendar readers see of the seat: its status, the refunds as they select them, and the attendee roster. */
async function accessOf(s: Seeded) {
  const seat = await prisma.appointmentParticipant.findUniqueOrThrow({
    where: { id: s.seatId },
    select: { status: true },
  });
  const payment = await prisma.payment.findUniqueOrThrow({
    where: { id: s.paymentId },
    select: {
      amountPaise: true,
      paymentIntent: true,
      refunds: { select: { amountPaise: true, status: true, metadata: true } },
    },
  });
  const attendees = await getEventAttendeeIds({
    id: s.appointmentId,
    class: { id: s.classId },
  });
  return {
    seat: seat.status,
    refundedOut: isFullyRefundedPurchase([payment]),
    plays: attendees.includes(s.userId),
  };
}

const kept = { seat: "CONFIRMED", refundedOut: false, plays: true };
const ended = { seat: "REFUNDED", refundedOut: true, plays: false };

/** The stored seat decision of each refund on the seat, in the order they were made. */
const seatDecisions = async (s: Seeded) =>
  (
    await prisma.refund.findMany({
      where: { paymentId: s.paymentId },
      orderBy: { createdAt: "asc" },
      select: { endsSeat: true },
    })
  ).map((r) => r.endsSeat);

beforeEach(() => void mockRevokeSeat.mockClear());

it("two sessions of four keep the seat; the next two, the last credit, end it as a whole restoration, once", async () => {
  const s = await seedCreditSeat();

  const first = await returnSessions(s, 2, `ops:${randomUUID()}`);
  expect(first.restoredPaise).toBe(CREDIT / 2);
  expect(await accessOf(s)).toEqual(kept);
  expect(await seatDecisions(s)).toEqual([false]);
  expect(mockRevokeSeat).not.toHaveBeenCalled();

  const lastKey = `ops:${randomUUID()}`;
  const last = await returnSessions(s, 2, lastKey);
  expect(last.restoredPaise).toBe(CREDIT / 2);
  expect(await accessOf(s)).toEqual(ended);
  expect(mockRevokeSeat).toHaveBeenCalledTimes(1);

  // A replay of the last stage answers the same refund and changes nothing.
  const replay = await returnSessions(s, 2, lastKey);
  expect(replay.refundId).toBe(last.refundId);
  expect(await accessOf(s)).toEqual(ended);
  expect(mockRevokeSeat).toHaveBeenCalledTimes(1);
  expect(await seatDecisions(s)).toEqual([false, true]);
});

it("a retry of a return's key with another session count is refused and restores nothing; the same count still replays", async () => {
  const s = await seedCreditSeat();
  const key = `ops:${randomUUID()}`;

  const first = await returnSessions(s, 2, key);
  const credit = await creditOf(s.paymentId);

  for (const sessions of [1, 3]) {
    await expect(returnSessions(s, sessions, key)).rejects.toMatchObject({
      code: "IDEMPOTENCY_KEY_REUSED",
      httpStatus: 422,
    });
  }
  expect(await creditOf(s.paymentId)).toEqual(credit);
  expect(await prisma.refund.count({ where: { paymentId: s.paymentId } })).toBe(
    1,
  );
  expect(await accessOf(s)).toEqual(kept);

  const replay = await returnSessions(s, 2, key);
  expect(replay).toMatchObject({
    refundId: first.refundId,
    restoredPaise: CREDIT / 2,
  });
  expect(await creditOf(s.paymentId)).toEqual(credit);
});

it("two returns racing on one key with different session counts leave one return; the other is refused", async () => {
  const s = await seedCreditSeat();
  const key = `ops:${randomUUID()}`;

  const [a, b] = await Promise.allSettled([
    returnSessions(s, 1, key),
    returnSessions(s, 2, key),
  ]);

  const won = [a, b].filter((r) => r.status === "fulfilled");
  const lost = [a, b].filter((r) => r.status === "rejected");
  expect(won).toHaveLength(1);
  expect(lost).toHaveLength(1);
  expect(lost[0]).toMatchObject({
    reason: { code: "IDEMPOTENCY_KEY_REUSED" },
  });
  expect(await prisma.refund.count({ where: { paymentId: s.paymentId } })).toBe(
    1,
  );
  const sessionsWon = a.status === "fulfilled" ? 1 : 2;
  expect((await creditOf(s.paymentId)).restored).toBe(
    (CREDIT / 4) * sessionsWon,
  );
});

it("all four sessions in one return end the seat the same way", async () => {
  const s = await seedCreditSeat();

  await returnSessions(s, 4, `ops:${randomUUID()}`);

  expect(await accessOf(s)).toEqual(ended);
  expect(await seatDecisions(s)).toEqual([true]);
  expect(mockRevokeSeat).toHaveBeenCalledTimes(1);
});

it("a seat paid by card is refused, with nothing written", async () => {
  const host = await seedHost();
  const cls = await seedClassUnderWay(host, {
    price: CREDIT,
    sessions: 4,
    delivered: 0,
  });
  const { paymentId } = await seatClassBuyer(cls, {
    price: CREDIT,
    sessions: 4,
  });

  await expect(
    restoreSessionCredits({
      paymentId,
      sessions: 2,
      reason: "host cancelled sessions",
      initiatedByUserId: null,
      dedupeKey: `ops:${randomUUID()}`,
    }),
  ).rejects.toMatchObject({ code: "NOT_CREDIT_FUNDED" });
  expect(await prisma.refund.count({ where: { paymentId } })).toBe(0);
});

/** Paise of the payment's credit still consumed, and paise its returns restored. */
async function creditOf(paymentId: string) {
  const usage = await prisma.referralCreditUsage.findMany({
    where: { paymentId },
    select: { amountPaise: true, restoredAmountPaise: true },
  });
  return {
    consumed: usage.reduce((sum, u) => sum + Number(u.amountPaise), 0),
    restored: usage.reduce((sum, u) => sum + Number(u.restoredAmountPaise), 0),
  };
}

const revocationIntents = (userId: string) =>
  prisma.streamRevocationOutbox.count({ where: { userId } });

describe("₹1,000 of credit over three sessions, which 3 does not divide", () => {
  const ONE_THOUSAND = 100_000;

  it("two returns then the last give back every paisa and end the seat once; a replay of the last changes nothing", async () => {
    const s = await seedCreditSeat({ credit: ONE_THOUSAND, sessions: 3 });

    await returnSessions(s, 2, `ops:${randomUUID()}`);
    expect(await accessOf(s)).toEqual(kept);
    const lastKey = `ops:${randomUUID()}`;
    const last = await returnSessions(s, 1, lastKey);
    const replay = await returnSessions(s, 1, lastKey);

    expect(last.restoredPaise).toBe(33_334);
    expect(replay.refundId).toBe(last.refundId);
    expect(await creditOf(s.paymentId)).toEqual({
      consumed: 0,
      restored: ONE_THOUSAND,
    });
    expect(await accessOf(s)).toEqual(ended);
    expect(await revocationIntents(s.userId)).toBe(1);
    expect(mockRevokeSeat).toHaveBeenCalledTimes(1);
  });

  it("one return of all three gives back every paisa and ends the seat", async () => {
    const s = await seedCreditSeat({ credit: ONE_THOUSAND, sessions: 3 });

    const all = await returnSessions(s, 3, `ops:${randomUUID()}`);

    expect(all.restoredPaise).toBe(ONE_THOUSAND);
    expect(await creditOf(s.paymentId)).toEqual({
      consumed: 0,
      restored: ONE_THOUSAND,
    });
    expect(await accessOf(s)).toEqual(ended);
  });

  it("with one session delivered, the two missed come back at their own prices, the last with the odd paisa, and the delivered one's credit stays spent", async () => {
    const s = await seedCreditSeat({
      credit: ONE_THOUSAND,
      sessions: 3,
      delivered: 1,
    });

    const back = await returnSessions(s, 2, `ops:${randomUUID()}`);

    expect(back.restoredPaise).toBe(66_667);
    expect(await creditOf(s.paymentId)).toEqual({
      consumed: 33_333,
      restored: 66_667,
    });
    expect(await accessOf(s)).toEqual(kept);
    expect(mockRevokeSeat).not.toHaveBeenCalled();
  });
});

/**
 * A credit-funded plan of `sessions` weekly sessions bought with `credit` paise
 * of referral credit, already ended as `status`, its first `delivered` held.
 */
async function seedCreditPlan(shape: {
  credit: number;
  sessions: number;
  delivered: number;
  status: "CANCELLED" | "COMPLETED";
}) {
  const host = await seedHost();
  const buyer = await seedLearner();
  const plan = await prisma.mentorshipPlan.create({
    data: {
      title: "Database tier plan",
      pricePaise: BigInt(shape.credit),
      totalSessions: shape.sessions,
      sessionsPerWeek: 1,
      durationInMonths: 1,
      expertProfileId: host.expertProfileId,
    },
    select: { id: true },
  });
  const mentorship = await prisma.mentorship.create({
    data: {
      mentorshipPlanId: plan.id,
      requestedById: buyer.learnerProfileId,
      status: shape.status,
      bookingSource: "DIRECT_CHECKOUT",
      sessionsTotal: shape.sessions,
      schedulingPeriodStartsAt: new Date(Date.now() - 35 * DAY_MS),
      schedulingPeriodEndsAt: new Date(Date.now() - 7 * DAY_MS),
      schedulingTimezone: "UTC",
    },
    select: { id: true },
  });
  const appointment = await prisma.appointment.create({
    data: { appointmentType: "MENTORSHIP", mentorshipId: mentorship.id },
    select: { id: true },
  });
  for (let week = 0; week < shape.delivered; week++) {
    const startsAt = new Date(Date.now() - (30 - 7 * week) * DAY_MS);
    await prisma.appointmentOccurrence.create({
      data: {
        appointmentId: appointment.id,
        ordinal: week + 1,
        startsAt,
        endsAt: new Date(startsAt.getTime() + HOUR_MS),
        isTentative: false,
        expertProfileId: host.expertProfileId,
        completionStatus: "COMPLETED",
        completedAt: startsAt,
      },
    });
  }
  const { paymentId } = await creditPayment(
    buyer.userId,
    appointment.id,
    shape.credit,
  );
  return { paymentId, expertProfileId: host.expertProfileId };
}

it("a cancelled credit-funded plan of three sessions gets every paisa back over two returns", async () => {
  const { paymentId } = await seedCreditPlan({
    credit: 100_000,
    sessions: 3,
    delivered: 0,
    status: "CANCELLED",
  });

  await restoreSessionCredits({
    paymentId,
    sessions: 2,
    reason: "plan cancelled",
    initiatedByUserId: null,
    dedupeKey: `ops:${randomUUID()}`,
  });
  const last = await restoreSessionCredits({
    paymentId,
    sessions: 1,
    reason: "plan cancelled",
    initiatedByUserId: null,
    dedupeKey: `ops:${randomUUID()}`,
  });

  expect(last.restoredPaise).toBe(33_334);
  expect(await creditOf(paymentId)).toEqual({
    consumed: 0,
    restored: 100_000,
  });
  const payment = await prisma.payment.findUniqueOrThrow({
    where: { id: paymentId },
    select: {
      amountPaise: true,
      paymentIntent: true,
      refunds: { select: { amountPaise: true, status: true, metadata: true } },
    },
  });
  expect(isFullyRefundedPurchase([payment])).toBe(true);
});

it("staff returning a credit that expired restore it, so the last return still ends the seat", async () => {
  const s = await seedCreditSeat({ expired: true });

  await returnSessions(s, 2, `ops:${randomUUID()}`);
  expect(await accessOf(s)).toEqual(kept);
  await returnSessions(s, 2, `ops:${randomUUID()}`);

  expect((await creditOf(s.paymentId)).consumed).toBe(0);
  expect(await accessOf(s)).toEqual(ended);
});

/**
 * The booking's earnings and journal as the earnings pipeline leaves them: a
 * READY expert earning, an optional organisation share and GST, and the
 * platform fee as the rest of the credit the journal debited to PLATFORM_PROMO.
 */
async function seedPayable(
  s: Seeded,
  shape: {
    credit: number;
    expert: number;
    org?: number;
    taxPaise?: number;
    couponPaise?: number;
  },
) {
  const { credit, expert, org = 0, taxPaise = 0, couponPaise = 0 } = shape;
  const fee = credit + couponPaise - expert - org - taxPaise;
  const earning = await prisma.expertEarnings.create({
    data: {
      expertProfileId: s.expertProfileId,
      paymentId: s.paymentId,
      grossAmountPaise: BigInt(credit + couponPaise - taxPaise),
      platformFeePaise: BigInt(fee),
      expertSharePaise: BigInt(expert),
      status: "READY",
    },
    select: { id: true },
  });
  const postings: Posting[] = [
    {
      account: { kind: "PLATFORM_PROMO" },
      direction: "DEBIT",
      amountPaise: credit,
    },
    {
      account: {
        kind: "EXPERT_PAYABLE",
        expertProfileId: s.expertProfileId,
      },
      direction: "CREDIT",
      amountPaise: expert,
    },
    {
      account: { kind: "PLATFORM_FEE" },
      direction: "CREDIT",
      amountPaise: fee,
    },
  ];
  let orgEarningId: string | null = null;
  if (org > 0) {
    const organization = await prisma.organization.create({
      data: { name: "Host org", slug: `host-${randomUUID()}` },
      select: { id: true },
    });
    orgEarningId = (
      await prisma.organizationEarnings.create({
        data: {
          organizationId: organization.id,
          paymentId: s.paymentId,
          grossAmountPaise: BigInt(credit + couponPaise - taxPaise),
          platformFeePaise: BigInt(fee),
          orgSharePaise: BigInt(org),
          expertSharePaise: BigInt(expert),
          status: "READY",
        },
        select: { id: true },
      })
    ).id;
    postings.push({
      account: { kind: "ORG_PAYABLE", organizationId: organization.id },
      direction: "CREDIT",
      amountPaise: org,
    });
  }
  if (couponPaise > 0) {
    postings.push({
      account: { kind: "DISCOUNT" },
      direction: "DEBIT",
      amountPaise: couponPaise,
    });
  }
  if (taxPaise > 0) {
    postings.push({
      account: { kind: "GST_PAYABLE" },
      direction: "CREDIT",
      amountPaise: taxPaise,
    });
  }
  await prisma.$transaction((tx) =>
    postLedgerTxn(tx, {
      idempotencyKey: `booking:${s.paymentId}`,
      kind: "BOOKING",
      paymentId: s.paymentId,
      postings,
    }),
  );
  return { earningId: earning.id, orgEarningId };
}

/** Each refund journal's signed lines per account kind, oldest first, and every kind's net over all the payment's journals. */
async function journalOf(paymentId: string) {
  const entries = await prisma.ledgerEntry.findMany({
    where: { transaction: { paymentId } },
    orderBy: [{ transaction: { postedAt: "asc" } }, { createdAt: "asc" }],
    select: {
      direction: true,
      amountPaise: true,
      account: { select: { kind: true } },
      transaction: { select: { id: true, kind: true } },
    },
  });
  const stages = new Map<string, Record<string, number>>();
  const net: Record<string, number> = {};
  for (const e of entries) {
    const signed = (e.direction === "DEBIT" ? 1 : -1) * Number(e.amountPaise);
    net[e.account.kind] = (net[e.account.kind] ?? 0) + signed;
    if (e.transaction.kind !== "REFUND") continue;
    const stage = stages.get(e.transaction.id) ?? {};
    stage[e.account.kind] = (stage[e.account.kind] ?? 0) + signed;
    stages.set(e.transaction.id, stage);
  }
  return { stages: [...stages.values()], net };
}

const allNetZero = (net: Record<string, number>) =>
  Object.fromEntries(Object.keys(net).map((k) => [k, 0]));

async function earningOf(id: string) {
  const row = await prisma.expertEarnings.findUniqueOrThrow({
    where: { id },
    select: { status: true, refundedSharePaise: true },
  });
  return { status: row.status, refunded: Number(row.refundedSharePaise) };
}

/** Returns `sessions` and replays the same key, which must answer the same refund. */
async function returnTwice(s: Seeded, sessions: number) {
  const key = `ops:${randomUUID()}`;
  const first = await returnSessions(s, sessions, key);
  const replay = await returnSessions(s, sessions, key);
  expect(replay.refundId).toBe(first.refundId);
  return first;
}

describe("the expert's ₹800 payable on a ₹1,000 class returned in stages", () => {
  const ONE_THOUSAND = 100_000;
  const EXPERT = 80_000;

  it("two sessions then the last, each replayed, reverse every paisa of it and leave nothing to pay", async () => {
    const s = await seedCreditSeat({ credit: ONE_THOUSAND, sessions: 3 });
    const { earningId } = await seedPayable(s, {
      credit: ONE_THOUSAND,
      expert: EXPERT,
    });

    await returnTwice(s, 2);
    await returnTwice(s, 1);

    expect(await creditOf(s.paymentId)).toEqual({
      consumed: 0,
      restored: ONE_THOUSAND,
    });
    expect(await earningOf(earningId)).toEqual({
      status: "REFUNDED",
      refunded: EXPERT,
    });
    const { stages, net } = await journalOf(s.paymentId);
    expect(stages.map((j) => j.EXPERT_PAYABLE)).toEqual([53_332, 26_668]);
    expect(stages.map((j) => -j.PLATFORM_PROMO)).toEqual([66_666, 33_334]);
    expect(net).toEqual(allNetZero(net));
    expect((await checkPayoutEligibility(s.expertProfileId)).readyAmount).toBe(
      0,
    );
  });

  it("three returns of one session each sum to the whole payable", async () => {
    const s = await seedCreditSeat({ credit: ONE_THOUSAND, sessions: 3 });
    const { earningId } = await seedPayable(s, {
      credit: ONE_THOUSAND,
      expert: EXPERT,
    });

    await returnTwice(s, 1);
    await returnTwice(s, 1);
    await returnTwice(s, 1);

    expect(await earningOf(earningId)).toEqual({
      status: "REFUNDED",
      refunded: EXPERT,
    });
    const { stages, net } = await journalOf(s.paymentId);
    expect(stages.map((j) => j.EXPERT_PAYABLE)).toEqual([
      26_666, 26_666, 26_668,
    ]);
    expect(net).toEqual(allNetZero(net));
  });

  it("with GST, a coupon and an organisation share over seven sessions, returns of three, three and one close every account", async () => {
    const s = await seedCreditSeat({
      credit: ONE_THOUSAND,
      sessions: 7,
      taxPaise: 15_254,
    });
    const { earningId, orgEarningId } = await seedPayable(s, {
      credit: ONE_THOUSAND,
      expert: 70_001,
      org: 9_999,
      taxPaise: 15_254,
      couponPaise: 5_001,
    });

    await returnTwice(s, 3);
    await returnTwice(s, 3);
    await returnTwice(s, 1);

    expect(await earningOf(earningId)).toEqual({
      status: "REFUNDED",
      refunded: 70_001,
    });
    const org = await prisma.organizationEarnings.findUniqueOrThrow({
      where: { id: orgEarningId! },
      select: { status: true, refundedAmountPaise: true },
    });
    expect([org.status, Number(org.refundedAmountPaise)]).toEqual([
      "REFUNDED",
      9_999,
    ]);
    const { stages, net } = await journalOf(s.paymentId);
    // Each stage posts its cumulative target less what is posted: never past the target.
    expect(stages.map((j) => j.EXPERT_PAYABLE)).toEqual([
      29_998, 29_999, 10_004,
    ]);
    expect(stages.map((j) => j.ORG_PAYABLE)).toEqual([4_285, 4_285, 1_429]);
    expect(stages.map((j) => j.GST_PAYABLE)).toEqual([6_537, 6_537, 2_180]);
    expect(stages.map((j) => -j.DISCOUNT)).toEqual([2_143, 2_143, 715]);
    expect(net).toEqual(allNetZero(net));
  });

  it("with one session delivered, two returned leave exactly that session's share payable", async () => {
    const s = await seedCreditSeat({
      credit: ONE_THOUSAND,
      sessions: 3,
      delivered: 1,
    });
    const { earningId } = await seedPayable(s, {
      credit: ONE_THOUSAND,
      expert: EXPERT,
    });

    await returnTwice(s, 2);

    expect(await earningOf(earningId)).toEqual({
      status: "READY",
      refunded: 53_333,
    });
    expect((await checkPayoutEligibility(s.expertProfileId)).readyAmount).toBe(
      EXPERT - 53_333,
    );
    const { stages } = await journalOf(s.paymentId);
    expect(stages.map((j) => j.EXPERT_PAYABLE)).toEqual([53_333]);
  });
});

/** The ₹6,000 plan's four weekly tranches: a ₹1,200 share each at a 20% fee. */
const WEEK = { gross: 150_000, fee: 30_000, share: 120_000 };

/**
 * A ₹6,000 credit-funded plan of four weekly sessions that ended with two
 * delivered, its booking journal, and weeks one and two paid out together;
 * weeks three and four wait unpaid and undated for the operator's return.
 */
async function seedHalfPaidCreditPlan() {
  const plan = await seedCreditPlan({
    credit: 600_000,
    sessions: 4,
    delivered: 2,
    status: "COMPLETED",
  });
  await postLedgerTxn(prisma, {
    idempotencyKey: `booking:${plan.paymentId}`,
    kind: "BOOKING",
    paymentId: plan.paymentId,
    postings: [
      {
        account: { kind: "PLATFORM_PROMO" },
        direction: "DEBIT",
        amountPaise: 600_000,
      },
      {
        account: {
          kind: "EXPERT_PAYABLE",
          expertProfileId: plan.expertProfileId,
        },
        direction: "CREDIT",
        amountPaise: 4 * WEEK.share,
      },
      {
        account: { kind: "PLATFORM_FEE" },
        direction: "CREDIT",
        amountPaise: 4 * WEEK.fee,
      },
    ],
  });
  const payoutId = await seedCompletedPayout(
    plan.expertProfileId,
    2 * WEEK.share,
  );
  for (let cycleOrdinal = 0; cycleOrdinal < 4; cycleOrdinal++) {
    const paid = cycleOrdinal < 2;
    await prisma.expertEarnings.create({
      data: {
        expertProfileId: plan.expertProfileId,
        paymentId: plan.paymentId,
        payoutId: paid ? payoutId : null,
        grossAmountPaise: BigInt(WEEK.gross),
        platformFeePaise: BigInt(WEEK.fee),
        expertSharePaise: BigInt(WEEK.share),
        cycleOrdinal,
        status: paid ? "PAID" : "PENDING",
        paidAt: paid ? new Date() : null,
        holdUntilAt: null,
      },
    });
  }
  return { ...plan, payoutId };
}

/** What the return left on each tranche in plan order, the payout, the expert's ledger and the credit still spent. */
async function trancheBooks(
  plan: Awaited<ReturnType<typeof seedHalfPaidCreditPlan>>,
) {
  const earnings = await prisma.expertEarnings.findMany({
    where: { paymentId: plan.paymentId },
    orderBy: { cycleOrdinal: "asc" },
    select: { status: true, refundedSharePaise: true },
  });
  return {
    earnings: earnings.map((e) => ({
      status: e.status,
      reversedPaise: Number(e.refundedSharePaise),
    })),
    clawbacks: await clawbacksAgainst(plan.payoutId),
    owedByExpertPaise: await balancePaise(
      "EXPERT_RECEIVABLE",
      plan.expertProfileId,
    ),
    payableToExpertPaise: await balancePaise(
      "EXPERT_PAYABLE",
      plan.expertProfileId,
    ),
    creditConsumedPaise: (await creditOf(plan.paymentId)).consumed,
  };
}

describe("a ₹6,000 credit-funded plan with two of four weekly tranches paid out", () => {
  it("₹3,000 of credit returned for the two undelivered sessions comes from the two unpaid weeks, and nothing is clawed back", async () => {
    const plan = await seedHalfPaidCreditPlan();

    const back = await restoreSessionCredits({
      paymentId: plan.paymentId,
      sessions: 2,
      reason: "plan ended",
      initiatedByUserId: null,
      dedupeKey: `ops:${randomUUID()}`,
    });

    expect(back.restoredPaise).toBe(300_000);
    expect(await trancheBooks(plan)).toEqual({
      earnings: [
        { status: "PAID", reversedPaise: 0 },
        { status: "PAID", reversedPaise: 0 },
        { status: "REFUNDED", reversedPaise: WEEK.share },
        { status: "REFUNDED", reversedPaise: WEEK.share },
      ],
      clawbacks: [],
      owedByExpertPaise: 0,
      payableToExpertPaise: 0,
      creditConsumedPaise: 300_000,
    });
  });

  it("all ₹6,000 restored reverses every week and claws ₹2,400 back from the two paid ones", async () => {
    const plan = await seedHalfPaidCreditPlan();

    await refundBookingPayment({
      paymentId: plan.paymentId,
      reason: "goodwill",
      initiatedByUserId: null,
    });

    expect(await trancheBooks(plan)).toEqual({
      earnings: [0, 1, 2, 3].map(() => ({
        status: "REFUNDED",
        reversedPaise: WEEK.share,
      })),
      clawbacks: [clawback(2 * WEEK.share)],
      owedByExpertPaise: 2 * WEEK.share,
      payableToExpertPaise: 0,
      creditConsumedPaise: 0,
    });
  });
});

it("a ₹1,000 credit seat, half returned before its payout and half after: the payout withheld ₹25 and sent ₹375, and the second return gives back the ₹25 and claws back the ₹375", async () => {
  const s = await seedCreditSeat({ credit: 100_000, sessions: 2 });
  const { earningId } = await seedPayable(s, {
    credit: 100_000,
    expert: 80_000,
  });
  await returnTwice(s, 1);

  // The payout pays the ₹400 share left and withholds 5% of the gross it reads for it.
  const paidPaise = 80_000 - (await earningOf(earningId)).refunded;
  const withheldPaise = prorate(
    await earningsGrossPaise(prisma, { id: earningId }, paidPaise),
    500,
    10_000,
  );
  const payoutId = await seedCompletedPayout(s.expertProfileId, paidPaise, {
    paise: withheldPaise,
    rateBps: 500,
  });
  await prisma.expertEarnings.update({
    where: { id: earningId },
    data: { status: "PAID", payoutId, paidAt: new Date() },
  });
  await returnTwice(s, 1);

  expect({
    paidPaise,
    withheldPaise,
    taxBackPaise: await tdsReversedPaise(payoutId),
    owedByExpertPaise: await balancePaise(
      "EXPERT_RECEIVABLE",
      s.expertProfileId,
    ),
    clawbacks: await clawbacksAgainst(payoutId),
  }).toEqual({
    paidPaise: 40_000,
    withheldPaise: 2_500,
    taxBackPaise: 2_500,
    owedByExpertPaise: 37_500,
    clawbacks: [clawback(37_500)],
  });
});
