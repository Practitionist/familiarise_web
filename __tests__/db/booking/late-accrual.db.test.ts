/**
 * Earnings written after a refund settled end where earnings written at capture and then refunded end: the experts',
 * co-hosts' and host organisations' shares, each share's reversal rows, its holds, and every ledger account of the
 * payment. Real Postgres; each case runs one sale in both orders and compares them.
 */
import { expect, it, vi } from "vitest";
import "./harness-guard-mocks";
import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import prisma from "../../../lib/prisma";
import { seedOrgWithExpert } from "../enterprise/harness-org";
import {
  futureAt,
  HOUR_MS,
  seedLearner,
  seedHost,
  seedOneToOne,
  seedPaidMentorship,
} from "./harness";
import { banLearner } from "./harness-ban";
import { seatClassBuyer, seedClassUnderWay } from "./harness-class-series";
import { refundDoor } from "./harness-edges";
import { publishEveryHour, seedPaidTrialHold } from "./harness-host";
import { refundedPaise } from "./harness-refunds";
import { seedWebinar } from "./harness-seats";

vi.mock("../../../lib/feature-flags", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/feature-flags")>(
    "../../../lib/feature-flags",
  )),
  ENABLE_HOST_ORGS: true,
}));
/** How many of the next earnings writes fail. */
const mockAccrual = vi.hoisted(() => ({ failures: 0 }));
vi.mock("../../../lib/payments/payouts/earnings-service", async () => {
  const actual = await vi.importActual<
    typeof import("../../../lib/payments/payouts/earnings-service")
  >("../../../lib/payments/payouts/earnings-service");
  return {
    ...actual,
    createEarningsFromPayment: async (
      ...args: Parameters<typeof actual.createEarningsFromPayment>
    ) => {
      if (mockAccrual.failures > 0) {
        mockAccrual.failures--;
        throw new Error("earnings write failed");
      }
      return actual.createEarningsFromPayment(...args);
    },
  };
});

import { handlePaymentSuccess } from "../../../lib/payments/webhooks/handlers";
import {
  createEarningsFromPayment,
  resolvePaymentForEarnings,
} from "../../../lib/payments/payouts/earnings-service";
import { stampClassEndRefundsOwed } from "../../../lib/payments/operations/event-refunds";
import { applyRefundCascade } from "../../../lib/payments/operations/refund";
import {
  seatShareRefundKey,
  seatShareRowKey,
} from "../../../lib/payments/operations/seat-share-row";
import { dateClassSeatPay } from "../../../lib/payments/payouts/class-seat-pay";
import { stampOwedOrHeld } from "../../../lib/payments/operations/refund-owed";
import { syncPaymentEarnings } from "../../../scripts/earnings/sync-payment-earnings";

const SERIALIZABLE = {
  isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
  timeout: 20_000,
};
/** An odd price, a discount and GST, so every share rounds. */
const SALE = { amount: 80_003, original: 90_001, tax: 5_003 };

type Sale = { paymentId: string; type: string };

/** The seeded payment as a captured gateway order at {@link SALE}'s prices. */
async function sold(paymentId: string, type: string): Promise<Sale> {
  await prisma.$transaction([
    prisma.paymentLeg.updateMany({
      where: { paymentId },
      data: { amountPaise: BigInt(SALE.amount) },
    }),
    prisma.payment.update({
      where: { id: paymentId },
      data: {
        amountPaise: BigInt(SALE.amount),
        originalAmountPaise: BigInt(SALE.original),
        taxAmountPaise: BigInt(SALE.tax),
        paymentStatus: "SUCCEEDED",
        isMockPayment: false,
        capturedAt: new Date(),
      },
    }),
  ]);
  return { paymentId, type };
}

/** An accepted co-host on 20% of the plan. */
async function coHostOn(
  plan: { webinarPlanId: string } | { classPlanId: string },
) {
  const { expertProfileId } = await seedHost();
  const { id } = await prisma.collaborator.create({
    data: {
      ...plan,
      expertProfileId,
      collaboratorType: "webinarPlanId" in plan ? "WEBINAR" : "CLASS",
      role: "webinarPlanId" in plan ? "CO_HOST" : "CO_INSTRUCTOR",
      tier: "PRESENTER",
      revenueShareBps: 2_000,
    },
  });
  await prisma.collaborator.update({
    where: { id },
    data: { status: "ACCEPTED" },
  });
}

const CLASS = { price: 80_000, sessions: 4, delivered: 0 };

const SALES: Record<string, () => Promise<Sale>> = {
  consultation: async () => {
    const startsAt = futureAt(5, 9);
    const booking = await seedOneToOne(
      "consultation",
      await seedHost(),
      await seedLearner(),
      { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
      {
        status: "APPROVED",
        isTentative: false,
        payment: { status: "SUCCEEDED", expiresAt: null },
      },
    );
    return sold(booking.payment!.id, "CONSULTATION");
  },
  "mentorship in cycles": async () => {
    const { appointmentId } = await seedPaidMentorship(
      await seedHost(),
      await seedLearner(),
      futureAt(2, 9),
    );
    const { id } = await prisma.payment.findFirstOrThrow({
      where: { appointmentId },
      select: { id: true },
    });
    return sold(id, "MENTORSHIP");
  },
  trial: async () => {
    const host = await seedHost();
    const plan = await prisma.mentorshipPlan.create({
      data: {
        title: "Database tier plan",
        pricePaise: BigInt(80_000),
        expertProfileId: host.expertProfileId,
      },
    });
    await publishEveryHour(host);
    const { payment } = await seedPaidTrialHold(
      host,
      plan.id,
      new Date(Date.now() + HOUR_MS),
    );
    return sold(payment.id, "TRIAL");
  },
  "webinar with a co-host at a host organisation": async () => {
    const webinar = await seedWebinar({ capacity: 5 });
    await seedOrgWithExpert(webinar.host);
    await coHostOn({ webinarPlanId: webinar.planId });
    const seat = await seatClassBuyer(webinar, CLASS);
    return sold(seat.paymentId, "WEBINAR");
  },
  "class with a co-instructor": async () => {
    const cls = await seedClassUnderWay(await seedHost(), CLASS);
    const { classPlanId } = await prisma.class.findUniqueOrThrow({
      where: { id: cls.classId },
      select: { classPlanId: true },
    });
    await coHostOn({ classPlanId });
    const seat = await seatClassBuyer(cls, CLASS);
    return sold(seat.paymentId, "CLASS");
  },
  "webinar an organisation owns alone": async () => {
    const webinar = await seedWebinar({ capacity: 5 });
    const { orgId } = await seedOrgWithExpert();
    await prisma.webinarPlan.update({
      where: { id: webinar.planId },
      data: { expertProfileId: null, organizationId: orgId },
    });
    const seat = await seatClassBuyer(webinar, CLASS);
    return sold(seat.paymentId, "WEBINAR");
  },
};

/** The capture's own earnings write, in its transaction. */
async function accrueAtCapture({ paymentId, type }: Sale) {
  await prisma.$transaction(async (tx) => {
    const resolved = await resolvePaymentForEarnings(
      { id: paymentId },
      type,
      tx,
    );
    await createEarningsFromPayment({
      payment: resolved!.paymentForEarnings,
      appointmentType: resolved!.earningsAppointmentType,
      teamAt: resolved!.paymentForEarnings.capturedAt!,
      tx,
    });
  }, SERIALIZABLE);
}

type Purpose = "GOODWILL" | null;

/** A refund the gateway settled, with its cascade. */
async function settleRefund(
  { paymentId }: Sale,
  amountPaise: number,
  purpose: Purpose = null,
) {
  await prisma.$transaction(async (tx) => {
    const refund = await tx.refund.create({
      data: {
        paymentId,
        amountPaise: BigInt(amountPaise),
        status: "SUCCEEDED",
        refundId: `rfnd_dbtier_${randomUUID()}`,
        reason: "database tier",
        dedupeKey: `ops:${randomUUID()}`,
        purpose,
        paymentGateway: "RAZORPAY",
      },
    });
    await applyRefundCascade(tx, {
      paymentId,
      refundId: refund.id,
      amountPaise,
      reason: "database tier",
    });
  }, SERIALIZABLE);
}

/** Everything the two orders must agree on: shares with their reversals and holds, and each ledger account's balance. */
async function endState({ paymentId }: Sale, classId = "no class") {
  const earnings = await prisma.expertEarnings.findMany({
    where: { paymentId },
    select: {
      role: true,
      cycleOrdinal: true,
      status: true,
      expertSharePaise: true,
      refundedSharePaise: true,
      holdUntilAt: true,
      holds: {
        where: { releasedAt: null },
        select: { reason: true, sourceRef: true },
        orderBy: { sourceRef: "asc" },
      },
      reversals: {
        select: { amountPaise: true, cause: true, refundedTotalPaise: true },
        orderBy: { refundedTotalPaise: "asc" },
      },
    },
    orderBy: [{ role: "asc" }, { cycleOrdinal: "asc" }],
  });
  const organisations = await prisma.organizationEarnings.findMany({
    where: { paymentId },
    select: {
      role: true,
      status: true,
      orgSharePaise: true,
      refundedAmountPaise: true,
    },
    orderBy: { role: "asc" },
  });
  const entries = await prisma.ledgerEntry.findMany({
    where: { transaction: { paymentId } },
    select: {
      direction: true,
      amountPaise: true,
      account: { select: { kind: true, expertProfileId: true } },
    },
  });
  const roles = new Map(
    (
      await prisma.expertEarnings.findMany({
        where: { paymentId },
        select: { expertProfileId: true, role: true },
      })
    ).map((e) => [e.expertProfileId, e.role]),
  );
  const accounts: Record<string, number> = {};
  for (const { account, direction, amountPaise } of entries) {
    const name = [
      account.kind,
      account.expertProfileId && roles.get(account.expertProfileId),
    ]
      .filter(Boolean)
      .join(":");
    accounts[name] =
      (accounts[name] ?? 0) +
      (direction === "DEBIT" ? 1 : -1) * Number(amountPaise);
  }
  const state = {
    earnings: earnings.map((e) => ({
      ...e,
      holdUntilAt: e.holdUntilAt !== null,
      holds: e.holds.map((h) => ({
        ...h,
        // The two sales differ in their ids alone.
        sourceRef: h.sourceRef
          .replaceAll(paymentId, "<payment>")
          .replaceAll(classId, "<class>"),
      })),
    })),
    organisations,
    accounts: Object.fromEntries(
      Object.entries(accounts).filter(([, balance]) => balance !== 0),
    ),
  };
  // Prisma's rows carry inspection symbols that no two reads share.
  return JSON.parse(JSON.stringify(state)) as typeof state;
}

const REFUNDS: [string, [number, Purpose?][]][] = [
  ["one part refund", [[26_671]]],
  ["two part refunds", [[13_337], [20_011]]],
  ["goodwill and a part refund", [[5_001, "GOODWILL"], [13_337]]],
  ["part refunds that return everything", [[13_337], [SALE.amount - 13_337]]],
  ["a full refund", [[SALE.amount]]],
];

it.each(
  Object.keys(SALES).flatMap((sale) =>
    REFUNDS.map(([name, refunds]) => [sale, name, refunds] as const),
  ),
)("%s after %s", async (sale, _name, refunds) => {
  const [normal, late] = [await SALES[sale](), await SALES[sale]()];
  await accrueAtCapture(normal);
  for (const [paise, purpose] of refunds) {
    await settleRefund(normal, paise, purpose);
    await settleRefund(late, paise, purpose);
  }

  await syncPaymentEarnings();
  await syncPaymentEarnings();

  const expected = await endState(normal);
  expect(
    expected.earnings.length + expected.organisations.length,
  ).toBeGreaterThan(0);
  expect(await endState(late)).toEqual(expected);
});

/** The plan or the trial behind the sale, ended before its earnings are written. */
const ENDED: [string, string, (paymentId: string) => Promise<unknown>][] = [
  [
    "mentorship in cycles",
    "cancelled",
    (paymentId) =>
      prisma.mentorship.updateMany({
        where: { appointment: { payments: { some: { id: paymentId } } } },
        data: { status: "CANCELLED" },
      }),
  ],
  [
    "trial",
    "cancelled",
    (paymentId) =>
      prisma.trial.updateMany({
        where: { appointment: { payments: { some: { id: paymentId } } } },
        data: { status: "CANCELLED" },
      }),
  ],
  [
    "trial",
    "held",
    (paymentId) =>
      prisma.trial.updateMany({
        where: { appointment: { payments: { some: { id: paymentId } } } },
        data: { status: "COMPLETED", completedAt: new Date() },
      }),
  ],
];

it.each(ENDED)(
  "a %s that was %s gives the late shares a release date",
  async (sale, _how, end) => {
    const late = await SALES[sale]();
    await end(late.paymentId);
    await settleRefund(late, 13_337);

    await syncPaymentEarnings();

    const { earnings } = await endState(late);
    expect(earnings.length).toBeGreaterThan(0);
    expect(earnings.every((e) => e.holdUntilAt)).toBe(true);
  },
);

it("a refund that settles after the late accrual reverses the rest as it does after a normal one", async () => {
  const [normal, late] = [
    await SALES["class with a co-instructor"](),
    await SALES["class with a co-instructor"](),
  ];
  await accrueAtCapture(normal);
  await settleRefund(normal, 13_337);
  await settleRefund(late, 13_337);
  await syncPaymentEarnings();
  await settleRefund(normal, 20_011);
  await settleRefund(late, 20_011);

  expect(await endState(late)).toEqual(await endState(normal));
});

it("an accrual racing a refund's settle ends the same", async () => {
  const [normal, late] = [
    await SALES.consultation(),
    await SALES.consultation(),
  ];
  await accrueAtCapture(normal);
  await settleRefund(normal, 26_671);

  // The settle's caller retries a serialization failure, as every refund writer does.
  const settle = async (): Promise<void> => {
    try {
      await settleRefund(late, 26_671);
    } catch (error) {
      if (
        !(error instanceof Prisma.PrismaClientKnownRequestError) ||
        error.code !== "P2034"
      )
        throw error;
      await settle();
    }
  };
  await Promise.all([syncPaymentEarnings(), settle()]);
  await syncPaymentEarnings();

  expect(await endState(late)).toEqual(await endState(normal));
});

it("a share another refund still owes to a person holds the late earnings, as it holds earnings written at capture", async () => {
  const [normal, late] = [
    await SALES["class with a co-instructor"](),
    await SALES["class with a co-instructor"](),
  ];
  await accrueAtCapture(normal);
  for (const { paymentId } of [normal, late]) {
    await prisma.$transaction(async (tx) => {
      for (const door of ["first", "second"]) {
        await stampOwedOrHeld(tx, {
          paymentId,
          amountPaise: 20_000,
          key: `dbtier-${door}:${paymentId}`,
          reason: "database tier",
        });
      }
    }, SERIALIZABLE);
  }

  await syncPaymentEarnings();

  const state = await endState(late);
  expect(state).toEqual(await endState(normal));
  // A row for each of the two payees and four sessions.
  expect(state.earnings.map((e) => e.status)).toEqual(
    Array.from({ length: 8 }, () => "HELD"),
  );
});

/** What leaves a class seat's refund to a person, after a refund that records no purpose. */
const LEFT_TO_A_PERSON: [
  string,
  (seat: {
    paymentId: string;
    userId: string;
    classId: string;
    appointmentId: string;
  }) => Promise<unknown>,
][] = [
  ["a released seat", ({ userId }) => banLearner(userId)],
  [
    "a released seat whose answer the gateway has not settled",
    async ({ userId, paymentId }) => {
      await banLearner(userId);
      const row = await prisma.systemEvent.findFirstOrThrow({
        where: { correlationId: seatShareRowKey(paymentId) },
        select: { id: true },
      });
      await prisma.refund.create({
        data: {
          paymentId,
          amountPaise: BigInt(10_000),
          status: "PENDING",
          refundId: `pending_${randomUUID()}`,
          dedupeKey: seatShareRefundKey(row.id, paymentId),
          paymentGateway: "RAZORPAY",
        },
      });
    },
  ],
  [
    "a class end",
    async ({ classId, appointmentId }) => {
      await prisma.appointmentOccurrence.deleteMany({
        where: { appointmentId, completionStatus: "SCHEDULED" },
      });
      await prisma.$transaction(
        (tx) => stampClassEndRefundsOwed(tx, classId),
        SERIALIZABLE,
      );
    },
  ],
];

it.each(LEFT_TO_A_PERSON)(
  "%s left to a person holds the late earnings, as it holds earnings written at capture",
  async (_name, leave) => {
    const states: Awaited<ReturnType<typeof endState>>[] = [];
    for (const atCapture of [true, false]) {
      const cls = await seedClassUnderWay(await seedHost(), {
        ...CLASS,
        delivered: 2,
      });
      const seat = await seatClassBuyer(cls, CLASS);
      const sale = await sold(seat.paymentId, "CLASS");
      if (atCapture) await accrueAtCapture(sale);
      await settleRefund(sale, 5_003);
      await leave({ ...cls, ...seat });
      await syncPaymentEarnings();
      // The dates of the two sessions held, which a verdict or the seat's end gives rows written at capture.
      await prisma.$transaction((tx) =>
        dateClassSeatPay(tx, {
          appointmentId: cls.appointmentId,
          now: new Date(),
        }),
      );
      states.push(await endState(sale, cls.classId));
    }

    const [normal, late] = states;
    expect(normal.earnings.map((e) => [e.status, e.holds.length])).toEqual(
      Array.from({ length: CLASS.sessions }, () => ["HELD", 1]),
    );
    expect(late).toEqual(normal);
  },
);

it("a late class capture whose earnings writes both failed keeps the expert's part of the sessions still ahead", async () => {
  refundDoor.refundBookingPayment.mockReset();
  refundDoor.refundBookingPayment.mockImplementation(
    (
      (await vi.importActual<
        typeof import("../../../lib/payments/operations/booking-refund")
      >(
        "../../../lib/payments/operations/booking-refund",
      )) as typeof import("../../../lib/payments/operations/booking-refund")
    ).refundBookingPayment,
  );
  const lateSeat = async () => {
    const host = await seedHost();
    const cls = await seedClassUnderWay(host, {
      price: 30_000,
      sessions: 3,
      delivered: 0,
    });
    const { classPlanId } = await prisma.class.findUniqueOrThrow({
      where: { id: cls.classId },
      select: { classPlanId: true },
    });
    await prisma.classPlan.update({
      where: { id: classPlanId },
      data: { lateJoinUntilSession: 3 },
    });
    const startsAt = new Date(Date.now() - 10 * 60_000);
    await prisma.appointmentOccurrence.update({
      where: { id: cls.occurrenceIds[0] },
      data: { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
    });
    const seat = await seatClassBuyer(
      cls,
      { price: 30_000, sessions: 3 },
      { unpaid: true },
    );
    const payment = await prisma.payment.update({
      where: { id: seat.paymentId },
      data: {
        isMockPayment: false,
        expiresAt: new Date(Date.now() - 5 * 60_000),
      },
    });
    return { sale: { paymentId: seat.paymentId, type: "CLASS" }, payment };
  };
  const capture = async (failures: number) => {
    const { sale, payment } = await lateSeat();
    mockAccrual.failures = failures;
    expect(
      await handlePaymentSuccess(
        payment.paymentIntent,
        { appointmentType: "CLASS", userId: payment.userId },
        30_000,
      ),
    ).toBe("confirmed");
    expect(mockAccrual.failures).toBe(0);
    expect(await refundedPaise(sale.paymentId)).toBe(10_000);
    return sale;
  };
  const [normal, late] = [await capture(0), await capture(2)];
  expect((await endState(late)).earnings).toEqual([]);

  await syncPaymentEarnings();

  const state = await endState(late);
  expect(state).toEqual(await endState(normal));
  const total = (key: "expertSharePaise" | "refundedSharePaise") =>
    state.earnings.reduce((sum, e) => sum + Number(e[key]), 0);
  expect(total("expertSharePaise") - total("refundedSharePaise")).toBe(
    Math.ceil((total("expertSharePaise") * 2) / 3),
  );
});
