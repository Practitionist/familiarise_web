/**
 * A class seat paid in referral credit whose return a person sizes keeps the
 * expert's earning held until every item is answered: a ₹4,000 credit seat of
 * four ₹1,000 sessions, two delivered, ended by a ban. Real Postgres, the real
 * credit return and "No credit owed" writers and the release job.
 */
import { expect, it, vi } from "vitest";
import "./harness-guard-mocks.vt";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { closeCreditReturnWithoutCredit } from "../../../lib/payments/operations/credit-plan-return";
import { recordPartialCreditTx } from "../../../lib/payments/operations/partial-credit";
import { releaseEarningsFromHold } from "../../../scripts/earnings/release-earnings";
import { seedHost } from "./harness";
import { banLearner } from "./harness-ban";
import { seedClassUnderWay, soldSessions } from "./harness-class-series.vt";
import { opsAdmin } from "./harness-edges.vt";
import { queueRows, realWriterEachTest } from "./harness-guard-races.vt";
import { spendReferralCredit } from "./harness-seat-leave";
import { seedSeatBuyer } from "./harness-seats";

await realWriterEachTest();

const { restoreSessionCredits } = await vi.importActual<
  typeof import("../../../lib/payments/operations/booking-refund")
>("../../../lib/payments/operations/booking-refund");

const PRICE = 400_000;

/** A confirmed seat for all four sessions, bought twenty days ago with ₹4,000 of referral credit and no money. */
async function creditSeat(appointmentId: string) {
  const { userId } = await seedSeatBuyer();
  const createdAt = new Date(Date.now() - 20 * 86_400_000);
  const payment = await prisma.payment.create({
    data: {
      amountPaise: BigInt(0),
      originalAmountPaise: BigInt(PRICE),
      paymentMethod: "NONE",
      paymentIntent: `free_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
      paymentStatus: "SUCCEEDED",
      userId,
      appointmentId,
      isMockPayment: true,
      createdAt,
    },
  });
  await prisma.appointmentParticipant.create({
    data: {
      appointmentId,
      userId,
      role: "LEARNER",
      status: "CONFIRMED",
      paymentId: payment.id,
      ...soldSessions(4),
      createdAt,
    },
  });
  await spendReferralCredit(userId, payment.id, PRICE);
  return { userId, paymentId: payment.id };
}

/** The credit seat, its ban, and the expert's ₹3,200 earning past its hold date. */
async function bannedCreditSeat() {
  const host = await seedHost();
  const cls = await seedClassUnderWay(host, {
    price: PRICE,
    sessions: 4,
    delivered: 2,
  });
  const seat = await creditSeat(cls.appointmentId);
  await prisma.expertEarnings.create({
    data: {
      expertProfileId: host.expertProfileId,
      paymentId: seat.paymentId,
      grossAmountPaise: BigInt(PRICE),
      platformFeePaise: BigInt(80_000),
      expertSharePaise: BigInt(320_000),
      cycleOrdinal: 0,
      status: "PENDING",
      holdUntilAt: new Date(Date.now() - 60_000),
    },
  });
  expect((await banLearner(seat.userId)).failures).toEqual([]);
  return seat;
}

async function releaseJobRuns(paymentId: string) {
  expect((await releaseEarningsFromHold()).success).toBe(true);
  const { status } = await prisma.expertEarnings.findFirstOrThrow({
    where: { paymentId },
    select: { status: true },
  });
  return status;
}

const openItems = async (paymentId: string) =>
  (await queueRows(paymentId)).filter((r) => r.kind === "credit").length;

const returnSessions = (paymentId: string, sessions: number) =>
  restoreSessionCredits({
    paymentId,
    sessions,
    reason: "ops credit return",
    initiatedByUserId: opsAdmin.id,
    dedupeKey: `ops:credits:${randomUUID()}`,
  });

it("held until the credit of every queued item is returned", async () => {
  const { paymentId } = await bannedCreditSeat();
  await prisma.$transaction((tx) =>
    recordPartialCreditTx(tx, { paymentId, cause: "a second item" }),
  );
  expect(await releaseJobRuns(paymentId)).toBe("HELD");

  await returnSessions(paymentId, 1);
  expect(await openItems(paymentId)).toBe(1);
  expect(await releaseJobRuns(paymentId)).toBe("HELD");

  await returnSessions(paymentId, 1);
  expect(await openItems(paymentId)).toBe(0);
  expect(await releaseJobRuns(paymentId)).toBe("READY");
});

it("free once a person records that no credit is owed", async () => {
  const { paymentId } = await bannedCreditSeat();
  expect(await releaseJobRuns(paymentId)).toBe("HELD");

  await prisma.$transaction((tx) =>
    closeCreditReturnWithoutCredit(tx, {
      paymentId,
      initiatedByUserId: opsAdmin.id,
      reason: "the learner chose to stop",
    }),
  );

  expect(await openItems(paymentId)).toBe(0);
  expect(await releaseJobRuns(paymentId)).toBe("READY");
});
