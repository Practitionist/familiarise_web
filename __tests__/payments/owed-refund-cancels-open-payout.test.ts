/**
 * @vitest-environment node
 */

// Invariant: stamping an owed-refund marker cancels every payout that batched one
// of the payment's earnings and whose send has not started, claimed or not, and
// returns that payout's earnings to READY; the next batch pays the rest and leaves
// the owed one out. A payout whose send started is left alone, and so is an open
// one that was claimed before or carries a gateway id: it may have reached the
// gateway, so it keeps its earnings and is reported.

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  payoutsTable,
  prismaStub,
  resetRaceWorld,
  seedEarning,
  state,
} from "../fixtures/money-race-world";

vi.mock("../../lib/payments/payouts/payout-controls", async () =>
  (
    await vi.importActual<typeof import("../fixtures/payout-locks-open")>(
      "../fixtures/payout-locks-open",
    )
  ).payoutLocksOpen(),
);
vi.mock("../../lib/prisma", async () => ({
  __esModule: true,
  default: (
    await vi.importActual<typeof import("../fixtures/money-race-world")>(
      "../fixtures/money-race-world",
    )
  ).prismaStub,
}));
vi.mock("../../lib/redis", () => ({
  acquireLock: vi.fn().mockResolvedValue("tok"),
  releaseLock: vi.fn().mockResolvedValue(undefined),
  isMockRedis: vi.fn().mockReturnValue(false),
  checkRedisHealth: vi.fn().mockResolvedValue(true),
  isRedisCircuitOpen: vi.fn().mockReturnValue(false),
}));
// The clawback recovery reads and writes the ledger, which this suite does not model.
vi.mock("../../lib/payments/payouts/clawback-recovery", async () => ({
  ...(await vi.importActual<
    typeof import("../../lib/payments/payouts/clawback-recovery")
  >("../../lib/payments/payouts/clawback-recovery")),
  outstandingClawbackPaise: vi.fn().mockResolvedValue(0),
  recoverClawbackOnPayout: vi.fn().mockResolvedValue(0),
  releaseClawbackRecovery: vi.fn().mockResolvedValue(undefined),
}));
const recordSystemEventSafe = vi.hoisted(() =>
  vi.fn(async (_e: unknown) => undefined),
);
vi.mock("../../lib/enterprise/system-events", async () => ({
  ...(await vi.importActual<
    typeof import("../../lib/enterprise/system-events")
  >("../../lib/enterprise/system-events")),
  recordSystemEventSafe: (e: unknown) => recordSystemEventSafe(e),
}));
vi.mock("../../lib/payments/operations/booking-refund", () => ({
  refundBookingPayment: vi.fn(),
}));

import {
  stampRefundOwed,
  stampRefundsOwed,
  type RefundOwedMarker,
} from "../../lib/payments/operations/refund-owed";
import { createPayoutBatch } from "../../lib/payments/payouts/payout-service";
import { UNSENT_EXPERT_PAYOUT } from "../../lib/payments/payouts/unsent-payout";
import type { Tx } from "../../lib/prisma";

const marker = (paymentId: string): RefundOwedMarker => ({
  paymentId,
  amountPaise: 150_000,
  key: `cancel:appt:${paymentId}`,
  reason: "cancellation",
});

/** The world's transaction client, with the roster stamp's one raw statement modelled. */
const tx = {
  ...prismaStub,
  $executeRaw: vi.fn(async () => {
    let stamped = 0;
    for (const p of state.payments) {
      if (p.id !== "pay-1" || p.refundOwedKey) continue;
      p.refundOwedKey = marker("pay-1").key;
      stamped += 1;
    }
    return stamped;
  }),
} as unknown as Tx;

/** Two READY earnings of one expert on two payments, batched into one open payout. */
async function batchTwoEarnings() {
  seedEarning();
  seedEarning({ paymentId: "pay-2" });
  const batch = await createPayoutBatch();
  expect(batch.minted).toBe(1);
  expect(state.payouts[0]).toMatchObject({ id: "po-1", amountPaise: 800_000 });
  expect(state.earnings.map((e) => e.status)).toEqual(["BATCHED", "BATCHED"]);
}

beforeEach(() => {
  vi.clearAllMocks();
  resetRaceWorld();
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => vi.restoreAllMocks());

it.each([
  ["a door's stamp", () => stampRefundOwed(tx, marker("pay-1"))],
  ["a roster stamp", () => stampRefundsOwed(tx, [marker("pay-1")])],
])(
  "%s cancels the open payout, and the next batch pays the other earning only",
  async (_label, stamp) => {
    await batchTwoEarnings();

    await stamp();

    expect(state.payments[0].refundOwedKey).toBe(marker("pay-1").key);
    expect(payoutsTable.updateMany).toHaveBeenCalledWith({
      where: { id: "po-1", ...UNSENT_EXPERT_PAYOUT },
      data: expect.objectContaining({ status: "CANCELLED" }),
    });
    expect(recordSystemEventSafe).not.toHaveBeenCalled();
    expect(state.payouts[0].status).toBe("CANCELLED");
    for (const earning of state.earnings) {
      expect(earning).toMatchObject({ status: "READY", payoutId: null });
    }

    const next = await createPayoutBatch();

    expect(next.minted).toBe(1);
    expect(state.payouts[1]).toMatchObject({
      id: "po-2",
      amountPaise: 400_000,
    });
    expect(state.earnings[0]).toMatchObject({
      status: "READY",
      payoutId: null,
    });
    expect(state.earnings[1]).toMatchObject({
      status: "BATCHED",
      payoutId: "po-2",
    });
  },
);

it("a payout already being sent is left alone", async () => {
  await batchTwoEarnings();
  Object.assign(state.payouts[0], {
    status: "PROCESSING",
    sendStartedAt: new Date(),
  });

  await stampRefundOwed(tx, marker("pay-1"));

  expect(state.payouts[0].status).toBe("PROCESSING");
  expect(state.earnings.map((e) => e.status)).toEqual(["BATCHED", "BATCHED"]);
});

it.each([
  ["was claimed before", { retryCount: 1 }],
  ["carries a gateway payout id", { providerPayoutId: "pout_1" }],
])(
  "an open payout that %s is left alone with its earnings and reported once",
  async (_label, sign) => {
    await batchTwoEarnings();
    const before = state.payouts[0].status;
    Object.assign(state.payouts[0], sign);

    await stampRefundOwed(tx, marker("pay-1"));

    expect(state.payments[0].refundOwedKey).toBe(marker("pay-1").key);
    expect(state.payouts[0].status).toBe(before);
    expect(state.earnings.map((e) => e.status)).toEqual(["BATCHED", "BATCHED"]);
    expect(recordSystemEventSafe).toHaveBeenCalledTimes(1);
    expect(recordSystemEventSafe).toHaveBeenCalledWith(
      expect.objectContaining({
        category: "PAYOUT",
        context: expect.objectContaining({ expertPayoutIds: ["po-1"] }),
      }),
    );
  },
);
