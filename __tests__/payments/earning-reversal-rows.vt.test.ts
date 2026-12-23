/**
 * The earning reversal writer records one `ExpertEarningsReversal` row per change it
 * makes, in the caller's transaction and after its compare-and-set wins: the amount it
 * took, the earning's total after it, the status it pinned and the refund or dispute
 * behind it. A refused compare-and-set records nothing. ₹1,000 earning = 100,000 paise.
 */
import { expect, it, vi, type Mock } from "vitest";
import { EarningStatus } from "@prisma/client";

import { applyCappedEarningReversal } from "@/lib/payments/payouts/earning-reversal-cas";
import type { Tx } from "@/lib/prisma";

function harness(
  casCounts: number[],
  reread?: { status: EarningStatus; refundedSharePaise: number },
) {
  const updateMany = vi.fn();
  for (const count of casCounts) updateMany.mockResolvedValueOnce({ count });
  const findUnique = vi.fn(async () => reread ?? null);
  const create: Mock = vi.fn(async function () {
    return {};
  });
  const tx = {
    expertEarnings: { updateMany, findUnique },
    expertEarningsReversal: { create },
  } as unknown as Tx;
  return { tx, updateMany, create };
}

const row = (status: EarningStatus, refundedSharePaise: number) => ({
  id: "e1",
  expertSharePaise: 100_000,
  refundedSharePaise,
  status,
});

const written = (create: Mock) =>
  create.mock.calls.map(([{ data }]) => {
    const { id: _id, ...rest } = data as Record<string, unknown>;
    return rest;
  });

it("₹200 while READY, then ₹100 after payout: one row each, with the pinned status and the running total", async () => {
  const first = harness([1]);
  await applyCappedEarningReversal(first.tx, row("READY", 0), 20_000, {
    cause: "REFUND",
    refundId: "r1",
  });
  const second = harness([1]);
  await applyCappedEarningReversal(second.tx, row("PAID", 20_000), 10_000, {
    cause: "REFUND",
    refundId: "r2",
  });

  expect([...written(first.create), ...written(second.create)]).toEqual([
    {
      expertEarningsId: "e1",
      amountPaise: 20_000,
      refundedTotalPaise: 20_000,
      fromStatus: "READY",
      cause: "REFUND",
      refundId: "r1",
    },
    {
      expertEarningsId: "e1",
      amountPaise: 10_000,
      refundedTotalPaise: 30_000,
      fromStatus: "PAID",
      cause: "REFUND",
      refundId: "r2",
    },
  ]);
  // The row's id is minted by newId(), never left to a database default.
  expect(first.create.mock.calls[0][0].data.id).toEqual(expect.any(String));
});

it("a chargeback names its dispute and a credit return its credits refund", async () => {
  const lost = harness([1]);
  await applyCappedEarningReversal(lost.tx, row("PAID", 0), 50_000, {
    cause: "CHARGEBACK",
    disputeId: "d1",
  });
  const credit = harness([1]);
  await applyCappedEarningReversal(credit.tx, row("READY", 0), 25_000, {
    cause: "CREDIT_RETURN",
    refundId: "credits-row",
  });

  expect(written(lost.create)[0]).toMatchObject({
    cause: "CHARGEBACK",
    disputeId: "d1",
    fromStatus: "PAID",
  });
  expect(written(lost.create)[0]).not.toHaveProperty("refundId");
  expect(written(credit.create)[0]).toMatchObject({
    cause: "CREDIT_RETURN",
    refundId: "credits-row",
  });
});

it("a refused compare-and-set records nothing", async () => {
  const { tx, create } = harness([0, 0], {
    status: EarningStatus.READY,
    refundedSharePaise: 20_000,
  });
  const out = await applyCappedEarningReversal(tx, row("READY", 0), 20_000, {
    cause: "REFUND",
    refundId: "r1",
  });
  expect(out.reversedPaise).toBe(0);
  expect(create).not.toHaveBeenCalled();
});

it("after a lost race, the residual is recorded from the re-read status and total", async () => {
  // Another refund took ₹950 while this one read 0 and asked ₹200: ₹50 is left.
  const { tx, create } = harness([0, 1], {
    status: EarningStatus.BATCHED,
    refundedSharePaise: 95_000,
  });
  const out = await applyCappedEarningReversal(tx, row("READY", 0), 20_000, {
    cause: "REFUND",
    refundId: "r1",
  });
  expect(out.reversedPaise).toBe(5_000);
  expect(written(create)).toEqual([
    {
      expertEarningsId: "e1",
      amountPaise: 5_000,
      refundedTotalPaise: 100_000,
      fromStatus: "BATCHED",
      cause: "REFUND",
      refundId: "r1",
    },
  ]);
});

it("a row outside the caller's legal sources records nothing", async () => {
  const { tx, create, updateMany } = harness([]);
  await applyCappedEarningReversal(
    tx,
    row("PAID", 0),
    20_000,
    { cause: "REFUND", refundId: "r1" },
    [EarningStatus.READY],
  );
  expect(updateMany).not.toHaveBeenCalled();
  expect(create).not.toHaveBeenCalled();
});
