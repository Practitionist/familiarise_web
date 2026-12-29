/**
 * A class session ruled not held after its share was released, on real Postgres: the share is taken back while no
 * bank has it, out of the next batch and out of a payout that waits for approval, and a batch that claims it at the
 * same moment loses. Late earnings and a verdict on the same class take turns, so a held session is never undated.
 */
import { expect, it, vi } from "vitest";
import "./harness-guard-mocks";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { gate, seedLearner, untilLockWaiter } from "./harness";
import {
  accrue,
  classWithSeat,
  type ClassWithSeat,
  datesOf,
  EXPERT_HOLD_MS,
  expertRows,
  parks,
  ruled,
  rulesHeld,
} from "./harness-class-pay";
import { openPayoutControlsForSuite } from "./harness-payout-controls";
import { seedUser } from "../seed";

vi.mock("../../../lib/redis", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/redis")>(
    "../../../lib/redis",
  )),
  acquireLock: vi.fn(async () => "tok"),
  releaseLock: vi.fn(async () => undefined),
  isMockRedis: vi.fn(() => false),
  checkRedisHealth: vi.fn(async () => true),
}));
vi.mock("../../../lib/feature-flags", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/feature-flags")>(
    "../../../lib/feature-flags",
  )),
  ENABLE_HOST_ORGS: true,
}));

import { setSessionOutcome } from "../../../lib/backoffice/session-outcomes";
import { createPayoutBatch } from "../../../lib/payments/payouts/payout-service";
import { releaseEarningsFromHold } from "../../../scripts/earnings/release-earnings";

openPayoutControlsForSuite();

/** What the expert is owed for another sale; enough for a payout by itself. */
const OTHER_SHARE = 40_000;

/** Session 1 was held and its share released, beside another released share of the same expert. */
async function shareReleased() {
  const w = await classWithSeat();
  const { expertProfileId } = w.host;
  await accrue(w.seat.paymentId);
  const endedAt = await rulesHeld(w.cls, 1);
  await releaseEarningsFromHold();
  expect((await expertRows(w.seat.paymentId))[0].status).toBe("READY");
  await prisma.payoutAccount.create({
    data: {
      expertProfileId,
      provider: "RAZORPAY",
      accountType: "BANK_ACCOUNT",
      razorpayFundAccId: `fa_dbtier_${randomUUID()}`,
      isVerified: true,
      nameCheck: "MATCHED",
      isDefault: true,
    },
  });
  const other = await prisma.payment.create({
    data: {
      amountPaise: BigInt(50_000),
      originalAmountPaise: BigInt(50_000),
      paymentMethod: "CARD",
      paymentIntent: `order_dbtier_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
      paymentStatus: "SUCCEEDED",
      userId: (await seedLearner()).userId,
      isMockPayment: true,
      legs: { create: [{ source: "CARD", amountPaise: BigInt(50_000) }] },
      expiresAt: null,
    },
  });
  const { id: otherId } = await prisma.expertEarnings.create({
    data: {
      expertProfileId,
      paymentId: other.id,
      grossAmountPaise: BigInt(50_000),
      platformFeePaise: BigInt(10_000),
      expertSharePaise: BigInt(OTHER_SHARE),
      status: "READY",
      holdUntilAt: new Date(Date.now() - 60_000),
    },
  });
  return { ...w, endedAt, expertProfileId, otherId };
}

const firstShare = async (paymentId: string) => {
  const [row] = await expertRows(paymentId);
  return {
    status: row.status,
    payoutId: row.payoutId,
    holdUntilAt: row.holdUntilAt?.getTime() ?? null,
  };
};
const TAKEN_BACK = { status: "PENDING", payoutId: null, holdUntilAt: null };

const payoutsOf = async (expertProfileId: string) => {
  const rows = await prisma.expertPayout.findMany({
    where: { expertProfileId },
    orderBy: { createdAt: "asc" },
    select: { status: true, amountPaise: true },
  });
  return rows.map(({ status, amountPaise }) => ({ status, amountPaise }));
};

/** The ruling's own writes, in a transaction the test holds open. */
const ruling = async (w: ClassWithSeat, outcome: "HELD" | "CUT_SHORT") => {
  const actorUserId = (await seedUser("ADMIN")).userId;
  const parked = gate();
  const done = prisma.$transaction(
    async (tx) => {
      await setSessionOutcome(tx, {
        occurrenceId: w.cls.occurrenceIds[0],
        outcome,
        actorUserId,
      });
      await parked.park();
    },
    { timeout: 20_000 },
  );
  await Promise.race([parked.arrived, done]);
  return { done, commit: parked.open };
};

it("the next batch leaves the share out; ruled held again, it is dated and released again", async () => {
  const w = await shareReleased();
  await ruled(w.cls, 1, "CUT_SHORT");
  expect(await firstShare(w.seat.paymentId)).toEqual(TAKEN_BACK);

  await createPayoutBatch([w.expertProfileId]);
  expect(await payoutsOf(w.expertProfileId)).toEqual([
    { status: "PENDING", amountPaise: OTHER_SHARE },
  ]);

  await ruled(w.cls, 1, "HELD");
  await releaseEarningsFromHold();
  expect(await firstShare(w.seat.paymentId)).toEqual({
    status: "READY",
    payoutId: null,
    holdUntilAt: w.endedAt.getTime() + EXPERT_HOLD_MS,
  });
});

it("a payout that waits for approval is cancelled, and its other share goes with the next batch", async () => {
  const w = await shareReleased();
  await createPayoutBatch([w.expertProfileId]);
  expect((await firstShare(w.seat.paymentId)).status).toBe("BATCHED");

  await ruled(w.cls, 1, "CUT_SHORT");
  expect(await firstShare(w.seat.paymentId)).toEqual(TAKEN_BACK);

  await createPayoutBatch([w.expertProfileId]);
  const [cancelled, next] = await payoutsOf(w.expertProfileId);
  expect(cancelled.status).toBe("CANCELLED");
  expect(next).toEqual({ status: "PENDING", amountPaise: OTHER_SHARE });
});

it("a batch that claims the share while the ruling commits gets only the other share", async () => {
  const w = await shareReleased();
  const { done, commit } = await ruling(w, "CUT_SHORT");
  const batch = createPayoutBatch([w.expertProfileId]);
  await untilLockWaiter();
  commit();
  await done;

  expect(await batch).toMatchObject({ minted: 1, failed: 0 });
  expect(await firstShare(w.seat.paymentId)).toEqual(TAKEN_BACK);
  expect(await payoutsOf(w.expertProfileId)).toEqual([
    { status: "PENDING", amountPaise: OTHER_SHARE },
  ]);
});

it("late earnings that wait for a ruling are dated by that ruling", async () => {
  const w = await classWithSeat();
  const endedAt = await parks(w.cls, 1);
  const { done, commit } = await ruling(w, "HELD");
  const written = accrue(w.seat.paymentId, true);
  await untilLockWaiter();
  commit();
  await Promise.all([done, written]);

  expect(datesOf(await expertRows(w.seat.paymentId))).toEqual([
    endedAt.getTime() + EXPERT_HOLD_MS,
    null,
    null,
    null,
  ]);
});
