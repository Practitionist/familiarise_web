/**
 * The "When you get paid" read on real Postgres: a 20-seat class and a
 * four-week mentorship come back as one grouped row per booking, part and
 * state whose sums equal the rows', money as safe numbers, each unsettled
 * earning listed in the batch's order, paid rows older than 90 days left out,
 * a settled earning split by its reversal rows only when they cover its refunded
 * share, in two statements.
 */
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import type { EarningStatus } from "@prisma/client";
import prisma from "../../lib/prisma";
import { newId } from "../../lib/ids/new-id";
import { readEarningsSchedule } from "../../lib/data/consultant-earnings-schedule";
import { deriveEarningsSchedule } from "../../lib/dashboard/earnings-schedule";
import {
  changeWithNoRow,
  payOut,
  reverse,
  seedEarning,
} from "./booking/harness-earning-reversal";
import {
  HOUR_MS,
  seedConsultee,
  seedHost,
  seedPaidSubscription,
} from "./booking/harness";
import { seedUser } from "./seed";

const DAY_MS = 24 * HOUR_MS;
const SEAT = 800_000;
const SEAT_SHARE = 640_000;

async function seedClass(expertProfileId: string, firstStart: Date) {
  const plan = await prisma.classPlan.create({
    data: {
      title: `Schedule class ${randomUUID().slice(0, 8)}`,
      pricePaise: BigInt(SEAT),
      totalSessions: 8,
      expertProfileId,
    },
  });
  const cls = await prisma.class.create({
    data: { classPlanId: plan.id, status: "SCHEDULED" },
  });
  const appointment = await prisma.appointment.create({
    data: { appointmentType: "CLASS", classId: cls.id },
  });
  await prisma.appointmentOccurrence.createMany({
    data: Array.from({ length: 8 }, (_, i) => ({
      appointmentId: appointment.id,
      ordinal: i + 1,
      startsAt: new Date(firstStart.getTime() + i * 7 * DAY_MS),
      endsAt: new Date(firstStart.getTime() + i * 7 * DAY_MS + HOUR_MS),
      isTentative: false,
      expertProfileId,
    })),
  });
  return { planId: plan.id, title: plan.title, appointmentId: appointment.id };
}

async function seedSeatEarning(
  expertProfileId: string,
  appointmentId: string,
  holdUntilAt: Date,
  refundedSharePaise: number,
) {
  const { userId } = await seedUser("USER", "learner");
  const payment = await prisma.payment.create({
    data: {
      amountPaise: BigInt(SEAT),
      originalAmountPaise: BigInt(SEAT),
      paymentMethod: "CARD",
      paymentIntent: `order_dbtier_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
      paymentStatus: "SUCCEEDED",
      userId,
      appointmentId,
      isMockPayment: true,
      legs: { create: [{ source: "CARD", amountPaise: BigInt(SEAT) }] },
    },
  });
  const earning = await prisma.expertEarnings.create({
    data: {
      expertProfileId,
      paymentId: payment.id,
      grossAmountPaise: BigInt(SEAT),
      platformFeePaise: BigInt(SEAT - SEAT_SHARE),
      expertSharePaise: BigInt(SEAT_SHARE),
      status: "PENDING",
      holdUntilAt,
    },
    select: { id: true },
  });
  if (refundedSharePaise <= 0) return;
  const refund = await prisma.refund.create({
    data: {
      amountPaise: BigInt(refundedSharePaise),
      status: "SUCCEEDED",
      refundId: `rfnd_dbtier_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
      paymentId: payment.id,
      cascadedAt: new Date(),
    },
    select: { id: true },
  });
  await reverseShare(earning.id, refundedSharePaise, refund.id);
}

/**
 * An earning is inserted unreversed; its reversal is a later change with its row, as the
 * writer makes it. Raw SQL leaves `updatedAt` as the fixture set it.
 */
async function reverseShare(
  earningId: string,
  paise: number,
  refundId: string,
  toStatus?: EarningStatus,
) {
  if (paise <= 0) return;
  await prisma.$transaction(async (tx) => {
    const { status } = await tx.expertEarnings.findUniqueOrThrow({
      where: { id: earningId },
      select: { status: true },
    });
    const to = toStatus ?? status;
    await tx.$executeRaw`UPDATE "ExpertEarnings" SET "refundedSharePaise" = ${BigInt(paise)}, "status" = ${to}::"EarningStatus" WHERE "id" = ${earningId}::uuid`;
    await tx.expertEarningsReversal.create({
      data: {
        id: newId(),
        expertEarningsId: earningId,
        amountPaise: paise,
        refundedTotalPaise: paise,
        fromStatus: status,
        cause: "REFUND",
        refundId,
      },
    });
  });
}

/** Counts statements at the pg driver while `fn` runs. */
async function statementsOf(fn: () => Promise<unknown>): Promise<number> {
  const original = Client.prototype.query;
  let count = 0;
  Object.defineProperty(Client.prototype, "query", {
    configurable: true,
    writable: true,
    value: function query(this: Client, ...args: unknown[]) {
      count += 1;
      return Reflect.apply(original, this, args);
    },
  });
  try {
    await fn();
  } finally {
    Object.defineProperty(Client.prototype, "query", {
      configurable: true,
      writable: true,
      value: original,
    });
  }
  return count;
}

it("groups a class and a mentorship by booking, part and state in one statement", async () => {
  const now = new Date();
  const host = await seedHost();
  const firstStart = new Date(now.getTime() + 2 * DAY_MS);
  const cls = await seedClass(host.expertProfileId, firstStart);
  const classHold = new Date(firstStart.getTime() + 50 * 7 * DAY_MS);
  for (let seat = 0; seat < 20; seat += 1) {
    await seedSeatEarning(
      host.expertProfileId,
      cls.appointmentId,
      classHold,
      seat === 0 ? 100_000 : 0,
    );
  }

  const buyer = await seedConsultee();
  const plan = await seedPaidSubscription(host, buyer, now, {
    sessionsPerWeek: 1,
    totalSessions: 4,
  });
  const payment = await prisma.payment.findFirstOrThrow({
    where: { appointmentId: plan.appointmentId },
    select: { id: true },
  });
  const weekOneDated = new Date(now.getTime() + 3 * DAY_MS);
  await prisma.expertEarnings.createMany({
    data: [0, 1, 2, 3].map((cycleOrdinal) => ({
      expertProfileId: host.expertProfileId,
      paymentId: payment.id,
      grossAmountPaise: BigInt(100_000),
      platformFeePaise: BigInt(20_000),
      expertSharePaise: BigInt(80_000),
      cycleOrdinal,
      status: "PENDING" as const,
      holdUntilAt: cycleOrdinal === 0 ? weekOneDated : null,
    })),
  });
  // Paid more than 90 days ago: settled, and off the schedule.
  await prisma.expertEarnings.updateMany({
    where: { paymentId: payment.id, cycleOrdinal: 3 },
    data: {
      status: "PAID",
      paidAt: new Date(now.getTime() - 100 * DAY_MS),
      updatedAt: new Date(now.getTime() - 100 * DAY_MS),
    },
  });

  await readEarningsSchedule(host.expertProfileId, now); // warm the connection
  let rows: Awaited<ReturnType<typeof readEarningsSchedule>> = [];
  const statements = await statementsOf(async () => {
    rows = await readEarningsSchedule(host.expertProfileId, now);
  });
  // The money-owed ids by the batch's own predicate, then the grouped read.
  expect(statements).toBe(2);

  // The refunded seat's reversal has its row, so it groups apart from the 19 seats with none.
  const classRows = rows
    .filter((r) => r.planType === "class")
    .sort((a, b) => a.refundedPaise - b.refundedPaise);
  expect(classRows).toHaveLength(2);
  const common = {
    planId: cls.planId,
    title: cls.title,
    appointmentId: cls.appointmentId,
    ordinal: null,
    status: "PENDING",
    holdUntilAt: classHold,
    wasPaid: false,
    payoutStatus: null,
    disputeHold: false,
    paidAt: null,
  };
  expect(classRows).toMatchObject([
    {
      ...common,
      sharePaise: 19 * SEAT_SHARE,
      refundedPaise: 0,
      refundedBeforePayoutPaise: null,
    },
    {
      ...common,
      sharePaise: SEAT_SHARE,
      refundedPaise: 100_000,
      refundedBeforePayoutPaise: 100_000,
      takenBackAfterPayoutPaise: 0,
    },
  ]);
  for (const row of classRows) {
    expect(row.startedOn).toEqual(firstStart);
    expect(Number.isSafeInteger(row.sharePaise)).toBe(true);
    // Each row lists its seats in the batch's order.
    expect(
      row.earnings.every((e, i, all) => i === 0 || e.order > all[i - 1].order),
    ).toBe(true);
  }
  // Across both rows, the seats in the order they were created, the first one net of its refund.
  const seats = classRows
    .flatMap((r) => r.earnings)
    .sort((a, b) => a.order - b.order);
  expect(seats.map((e) => e.netPaise)).toEqual([
    SEAT_SHARE - 100_000,
    ...Array.from({ length: 19 }, () => SEAT_SHARE),
  ]);

  const weeks = rows
    .filter((r) => r.planType === "subscription")
    .sort((a, b) => (a.ordinal ?? 0) - (b.ordinal ?? 0));
  expect(
    weeks.map((r) => [r.ordinal, r.status, r.holdUntilAt, r.sharePaise]),
  ).toEqual([
    [0, "PENDING", weekOneDated, 80_000],
    [1, "PENDING", null, 80_000],
    [2, "PENDING", null, 80_000],
  ]);
  expect(weeks[0].title).toBe("Database tier subscription");
  expect(weeks[0].appointmentId).toBe(plan.appointmentId);

  // The grouped sums equal the per-row sums.
  const perRow = await prisma.expertEarnings.aggregate({
    where: {
      expertProfileId: host.expertProfileId,
      status: { notIn: ["PAID", "REFUNDED"] },
    },
    _sum: { expertSharePaise: true, refundedSharePaise: true },
  });
  expect(rows.reduce((sum, r) => sum + r.sharePaise, 0)).toBe(
    Number(perRow._sum.expertSharePaise),
  );
  expect(rows.reduce((sum, r) => sum + r.refundedPaise, 0)).toBe(
    Number(perRow._sum.refundedSharePaise),
  );
});

it("keeps an earning paid long ago while its refund is recent", async () => {
  const now = new Date();
  const host = await seedHost();
  const buyer = await seedConsultee();
  const plan = await seedPaidSubscription(host, buyer, now, {
    sessionsPerWeek: 1,
    totalSessions: 3,
  });
  const { id: paymentId } = await prisma.payment.findFirstOrThrow({
    where: { appointmentId: plan.appointmentId },
    select: { id: true },
  });
  const paidLongAgo = new Date(now.getTime() - 100 * DAY_MS);
  const refundedLately = new Date(now.getTime() - 5 * DAY_MS);
  // Week 1 paid long ago; week 2 paid then refunded in full lately; week 3 paid then partly refunded lately.
  const weeks = [
    { status: "PAID" as const, refunded: 0, updatedAt: paidLongAgo },
    {
      status: "REFUNDED" as const,
      refunded: 80_000,
      updatedAt: refundedLately,
    },
    { status: "PAID" as const, refunded: 20_000, updatedAt: refundedLately },
  ];
  // The refunds reached the earnings lately, after the payout.
  const refund = await prisma.refund.create({
    data: {
      amountPaise: BigInt(100_000),
      status: "SUCCEEDED",
      refundId: `rfnd_dbtier_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
      paymentId,
      cascadedAt: refundedLately,
    },
    select: { id: true },
  });
  for (const [cycleOrdinal, week] of weeks.entries()) {
    const earning = await prisma.expertEarnings.create({
      data: {
        expertProfileId: host.expertProfileId,
        paymentId,
        grossAmountPaise: BigInt(100_000),
        platformFeePaise: BigInt(20_000),
        expertSharePaise: BigInt(80_000),
        cycleOrdinal,
        status: "PAID",
        paidAt: paidLongAgo,
        updatedAt: week.updatedAt,
      },
      select: { id: true },
    });
    await reverseShare(earning.id, week.refunded, refund.id, week.status);
  }

  await readEarningsSchedule(host.expertProfileId, now); // warm the connection
  let rows: Awaited<ReturnType<typeof readEarningsSchedule>> = [];
  const statements = await statementsOf(async () => {
    rows = await readEarningsSchedule(host.expertProfileId, now);
  });
  // The money-owed ids by the batch's own predicate, then the grouped read.
  expect(statements).toBe(2);
  expect(
    rows
      .sort((a, b) => (a.ordinal ?? 0) - (b.ordinal ?? 0))
      .map((r) => [
        r.ordinal,
        r.status,
        r.wasPaid,
        r.refundedPaise,
        r.refundTiming,
      ]),
  ).toEqual([
    [1, "REFUNDED", true, 80_000, "after"],
    [2, "PAID", true, 20_000, "after"],
  ]);
  // Settled money waits for no batch.
  expect(rows.every((r) => r.earnings.length === 0)).toBe(true);
});

/** The schedule's settled lines for one expert, as [label, amount], from the real read. */
async function settledLines(expertProfileId: string, now: Date) {
  const rows = await readEarningsSchedule(expertProfileId, now);
  const { groups } = deriveEarningsSchedule(
    { rows, livePayoutsEnabled: true },
    {
      now,
      batchPayoutsCreatedAt: [],
      payoutBlocked: false,
      payoutsPaused: false,
      perPayoutCapPaise: null,
    },
  );
  return {
    rows,
    lines: groups.flatMap((g) => g.lines.map((l) => [l.label, l.amountPaise])),
  };
}

describe("a ₹1,000 earning reversed ₹200 before its payout and ₹100 after", () => {
  it("every reversal recorded: paid ₹800, taken back ₹100, refunded ₹200, in two statements", async () => {
    const now = new Date();
    const { host, earningId, refund } = await seedEarning();
    const r1 = await refund(25_000);
    await reverse(earningId, 20_000, { cause: "REFUND", refundId: r1.id });
    await payOut(host.expertProfileId, earningId);
    const r2 = await refund(12_500);
    await reverse(earningId, 10_000, { cause: "REFUND", refundId: r2.id });

    await readEarningsSchedule(host.expertProfileId, now); // warm the connection
    const statements = await statementsOf(() =>
      readEarningsSchedule(host.expertProfileId, now),
    );
    expect(statements).toBe(2);
    const { rows, lines } = await settledLines(host.expertProfileId, now);
    expect(rows).toMatchObject([
      {
        status: "PAID",
        refundedPaise: 30_000,
        refundedBeforePayoutPaise: 20_000,
        takenBackAfterPayoutPaise: 10_000,
      },
    ]);
    expect(lines).toEqual([
      ["Paid", 80_000],
      ["Taken back", 10_000],
      ["Refunded", 20_000],
    ]);
  });

  it("₹200 reversed before the rows were kept: no split, and the lines shown before the rows existed", async () => {
    const now = new Date();
    const { host, earningId, refund } = await seedEarning();
    // Before the rows were kept: the share changed with no row.
    await changeWithNoRow(earningId, 20_000);
    await payOut(host.expertProfileId, earningId);
    const r2 = await refund(12_500);
    await reverse(earningId, 10_000, { cause: "REFUND", refundId: r2.id });

    const { rows, lines } = await settledLines(host.expertProfileId, now);
    expect(rows).toMatchObject([
      {
        status: "PAID",
        refundedPaise: 30_000,
        refundedBeforePayoutPaise: null,
        takenBackAfterPayoutPaise: null,
      },
    ]);
    // No refund reached the earnings with a time, so the timing is unknown.
    expect(lines).toEqual([
      ["Paid", 70_000],
      ["Refunded", 30_000],
    ]);
  });

  it("₹200 reversed while BATCHED in a payout that had not paid it is refunded, not taken back", async () => {
    const now = new Date();
    const { host, earningId, refund } = await seedEarning();
    const payout = await prisma.expertPayout.create({
      data: {
        expertProfileId: host.expertProfileId,
        provider: "RAZORPAY",
        amountPaise: BigInt(100_000),
        status: "PROCESSING",
        method: "BANK_TRANSFER",
        idempotencyKey: `payout_dbtier_${randomUUID()}`,
      },
    });
    await prisma.expertEarnings.update({
      where: { id: earningId },
      data: { status: "BATCHED", payoutId: payout.id },
    });
    const r1 = await refund(25_000);
    await reverse(earningId, 20_000, { cause: "REFUND", refundId: r1.id });
    expect(
      await prisma.expertEarningsReversal.findFirstOrThrow({
        where: { expertEarningsId: earningId },
        select: { fromStatus: true, payoutId: true },
      }),
    ).toEqual({ fromStatus: "BATCHED", payoutId: payout.id });
    await prisma.expertPayout.update({
      where: { id: payout.id },
      data: { status: "COMPLETED", processedAt: now },
    });
    await prisma.expertEarnings.update({
      where: { id: earningId },
      data: { status: "PAID", paidAt: now },
    });

    const { rows, lines } = await settledLines(host.expertProfileId, now);
    expect(rows).toMatchObject([
      { refundedBeforePayoutPaise: 20_000, takenBackAfterPayoutPaise: 0 },
    ]);
    expect(lines).toEqual([
      ["Paid", 80_000],
      ["Refunded", 20_000],
    ]);
  });
});
