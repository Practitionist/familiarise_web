/**
 * The release job's "earnings available" bell on real Postgres: one bell per
 * expert per IST day, carrying the share less refunds of the rows that run
 * released; a later run the same IST day stages nothing new, the next IST day
 * stages one more, and nothing is staged while payouts are not live.
 */
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { applyCappedEarningReversal } from "../../../lib/payments/payouts/earning-reversal-cas";
import { releaseEarningsFromHold } from "../../../scripts/earnings/release-earnings";
import { seedConsultee, seedHost, seedPaidSubscription } from "./harness";

jest.mock("../../../lib/feature-flags", () => {
  const state = { live: true };
  return {
    ...jest.requireActual("../../../lib/feature-flags"),
    setLivePayouts: (live: boolean) => {
      state.live = live;
    },
    get ENABLE_LIVE_PAYOUTS() {
      return state.live;
    },
  };
});
const { setLivePayouts } = jest.requireMock<{
  setLivePayouts: (live: boolean) => void;
}>("../../../lib/feature-flags");

// Mon 11 Jan 2027, 15:30 IST. Only Date is faked.
const MON_1530_IST = new Date("2027-01-11T10:00:00.000Z");
const at = (iso: string) => jest.setSystemTime(new Date(iso));

beforeEach(() => {
  setLivePayouts(true);
  jest.useFakeTimers({
    now: MON_1530_IST,
    doNotFake: [
      "hrtime",
      "nextTick",
      "performance",
      "queueMicrotask",
      "requestAnimationFrame",
      "cancelAnimationFrame",
      "requestIdleCallback",
      "cancelIdleCallback",
      "setImmediate",
      "clearImmediate",
      "setInterval",
      "clearInterval",
      "setTimeout",
      "clearTimeout",
    ],
  });
});
afterEach(() => jest.useRealTimers());

/** A mentorship whose ₹800 weekly parts are added one by one, each dated at `holdUntilAt`. */
async function seedPlan() {
  const host = await seedHost();
  const buyer = await seedConsultee();
  const { appointmentId } = await seedPaidSubscription(
    host,
    buyer,
    new Date("2027-01-01T00:00:00.000Z"),
    { sessionsPerWeek: 1, totalSessions: 8 },
  );
  const { id: paymentId } = await prisma.payment.findFirstOrThrow({
    where: { appointmentId },
    select: { id: true },
  });
  const addParts = async (
    ordinals: number[],
    holdUntilAt: string,
    refunded = 0,
  ) => {
    await prisma.expertEarnings.createMany({
      data: ordinals.map((cycleOrdinal) => ({
        expertProfileId: host.expertProfileId,
        paymentId,
        grossAmountPaise: BigInt(100_000),
        platformFeePaise: BigInt(20_000),
        expertSharePaise: BigInt(80_000),
        cycleOrdinal,
        status: "PENDING" as const,
        holdUntilAt: new Date(holdUntilAt),
      })),
    });
    // An earning is inserted unreversed; its reversal is a later change, by the writer, of a settled refund.
    if (refunded > 0) {
      const refund = await prisma.refund.create({
        data: {
          paymentId,
          amountPaise: BigInt(refunded * ordinals.length),
          status: "SUCCEEDED",
          refundId: `rfnd_dbtier_${randomUUID()}`,
          paymentGateway: "RAZORPAY",
          cascadedAt: new Date(),
        },
        select: { id: true },
      });
      await prisma.$transaction(async (tx) => {
        const parts = await tx.expertEarnings.findMany({
          where: { paymentId, cycleOrdinal: { in: ordinals } },
          select: {
            id: true,
            expertSharePaise: true,
            refundedSharePaise: true,
            status: true,
          },
        });
        for (const part of parts)
          await applyCappedEarningReversal(tx, part, refunded, {
            cause: "REFUND",
            refundId: refund.id,
          });
      });
    }
  };
  return { host, addParts };
}

const bellsFor = (userId: string) =>
  prisma.notificationOutbox.findMany({
    where: { workflowId: "earnings-available", recipients: { has: userId } },
    orderBy: { createdAt: "asc" },
    select: { payload: true },
  });

it("rings once per expert per IST day with the share the run released", async () => {
  const { host, addParts } = await seedPlan();
  await addParts([0, 1, 2], "2027-01-11T09:00:00.000Z");
  await releaseEarningsFromHold();
  let bells = await bellsFor(host.userId);
  expect(bells).toHaveLength(1);
  expect(bells[0].payload).toMatchObject({
    amountPaise: 240_000,
    amount: "₹2,400.00",
    currency: "INR",
  });

  // Two more parts release later the same IST day: no second bell.
  await addParts([3, 4], "2027-01-11T10:30:00.000Z");
  at("2027-01-11T11:00:00.000Z");
  await releaseEarningsFromHold();
  expect(await bellsFor(host.userId)).toHaveLength(1);
  expect(
    await prisma.expertEarnings.count({
      where: { expertProfileId: host.expertProfileId, status: "READY" },
    }),
  ).toBe(5);

  // 00:01 IST on Tue 12 Jan is a new day: one more bell, net of a refund.
  await addParts([5], "2027-01-11T18:00:00.000Z", 30_000);
  at("2027-01-11T18:31:00.000Z");
  await releaseEarningsFromHold();
  bells = await bellsFor(host.userId);
  expect(bells).toHaveLength(2);
  expect(bells[1].payload).toMatchObject({ amountPaise: 50_000 });
});

it("stages no bell while payouts are not live", async () => {
  setLivePayouts(false);
  const { host, addParts } = await seedPlan();
  await addParts([0], "2027-01-11T09:00:00.000Z");
  await releaseEarningsFromHold();
  expect(
    await prisma.expertEarnings.count({
      where: { expertProfileId: host.expertProfileId, status: "READY" },
    }),
  ).toBe(1);
  expect(await bellsFor(host.userId)).toHaveLength(0);
});
