/**
 * @jest-environment node
 */

const mockStampSeat = jest.fn(async (..._a: unknown[]) => 1);
// The session return ledger is the database tier's to prove; these stubs carry no ledger rows.
jest.mock("@/lib/booking/session-returns");
jest.mock("@/lib/booking/participants", () => ({
  transitionParticipant: (...a: unknown[]) => mockStampSeat(...a),
}));
const mockIntentInTx = jest.fn(async (..._a: unknown[]) => new Date(0));
jest.mock("@/lib/stream/revocation-intents", () => ({
  persistRefundRevocationInTx: (...a: unknown[]) => mockIntentInTx(...a),
}));

const mockRestoreOwed = jest.fn(async (..._a: unknown[]) => undefined);
const mockCountDriveFailure = jest.fn(async (..._a: unknown[]) => undefined);
jest.mock("@/lib/payments/operations/owed-refund-failure", () => ({
  restoreOwedOnFailedRefund: (...a: unknown[]) => mockRestoreOwed(...a),
  countOwedDriveFailure: (...a: unknown[]) => mockCountDriveFailure(...a),
  reportFailedSessionRefund: async () => undefined,
}));

import { retireSupersededPlaceholderTx } from "@/lib/payments/operations/refund-placeholder";
import type { Tx } from "@/lib/prisma";

function fakeTx(deleted: number, survivor: { id: string } | null) {
  return {
    refund: {
      findUniqueOrThrow: jest.fn().mockResolvedValue({ metadata: {} }),
      deleteMany: jest.fn().mockResolvedValue({ count: deleted }),
      findUnique: jest.fn().mockResolvedValue(survivor),
      update: jest.fn().mockResolvedValue({}),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    supportFinancialRecommendation: {
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
  };
}

const placeholder = { id: "ph-1", dedupeKey: null, metadata: null };

describe("retireSupersededPlaceholderTx", () => {
  it("deletes only a pending, uncascaded placeholder", async () => {
    const tx = fakeTx(1, null);
    await retireSupersededPlaceholderTx(
      tx as unknown as Tx,
      placeholder,
      "w-1",
      "pending",
    );
    expect(tx.refund.deleteMany).toHaveBeenCalledWith({
      where: { id: "ph-1", status: "PENDING", cascadedAt: null },
    });
    expect(tx.refund.update).toHaveBeenCalledTimes(1);
  });

  it("is a no-op when a concurrent retirement already removed the placeholder", async () => {
    const tx = fakeTx(0, null);
    await retireSupersededPlaceholderTx(
      tx as unknown as Tx,
      placeholder,
      "w-1",
      "pending",
    );
    expect(tx.refund.update).not.toHaveBeenCalled();
  });

  it("refuses when the placeholder survives in another state", async () => {
    const tx = fakeTx(0, { id: "ph-1" });
    await expect(
      retireSupersededPlaceholderTx(
        tx as unknown as Tx,
        placeholder,
        "w-1",
        "pending",
      ),
    ).rejects.toThrow(/refusing to retire/);
    expect(tx.refund.update).not.toHaveBeenCalled();
  });

  it("decides a SUCCEEDED winner's seat from the placeholder's intent, in the same transaction", async () => {
    const intent = {
      keepSeat: false,
      keepSeatIfPartial: false,
    };
    const tx = {
      ...fakeTx(1, null),
      refund: {
        ...fakeTx(1, null).refund,
        // The webhook settled the winner with no intent; the merge just gave it the placeholder's.
        findUnique: jest.fn().mockResolvedValue({
          status: "SUCCEEDED",
          paymentId: "pay-1",
          metadata: { seatIntent: intent },
          payment: {
            amountPaise: 50_000,
            userId: "buyer-1",
            refunds: [{ amountPaise: 50_000, status: "SUCCEEDED" }],
            disputes: [],
          },
        }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };

    await expect(
      retireSupersededPlaceholderTx(
        tx as unknown as Tx,
        { ...placeholder, metadata: { seatIntent: intent } },
        "w-1",
        "processed",
      ),
    ).resolves.toMatchObject({ seat: { endsSeat: true } });
    expect(tx.refund.updateMany).toHaveBeenCalledWith({
      where: { id: "w-1", status: "SUCCEEDED" },
      data: { endsSeat: true },
    });
    expect(mockStampSeat).toHaveBeenCalledWith(
      tx,
      { paymentId: "pay-1" },
      "REFUNDED",
      expect.anything(),
    );
    expect(mockIntentInTx).toHaveBeenCalledWith(tx, {
      refundId: "w-1",
      payerUserId: "buyer-1",
    });
  });

  it.each([
    ["FAILED", "failed", 1, "FAILED", false],
    ["FAILED", "processed", 0, "PENDING", true],
    ["FAILED", "pending", 0, "PENDING", false],
    ["PENDING", "failed", 0, "PENDING", false],
  ] as const)(
    "a %s winner the gateway says is %s: the owed-refund claim is given back %i times, the row reads %s, and a late settle is asked for: %s",
    async (status, gatewaySays, times, after, settlesLate) => {
      const tx = fakeTx(1, null);
      tx.refund.findUniqueOrThrow.mockResolvedValue({ metadata: {}, status });
      const settledOwed = {
        key: "cancel:appt-1:pay-1",
        reason: "cancellation",
        owedPaise: 500_000,
        settledPaise: 500_000,
        stillOwedPaise: 0,
        note: "",
      };

      const retired = await retireSupersededPlaceholderTx(
        tx as unknown as Tx,
        { ...placeholder, metadata: { settledOwed } },
        "w-1",
        gatewaySays,
      );

      expect(retired).toMatchObject({ status: after, settlesLate });
      // The CAS revival from FAILED, when the gateway has the refund in flight or processed.
      const revival = {
        where: { id: "w-1", status: "FAILED" },
        data: { status: "PENDING", updatedAt: expect.any(Date) },
      };
      expect(tx.refund.updateMany.mock.calls).toEqual(
        Array(Number(after !== status)).fill([revival]),
      );

      expect(mockRestoreOwed.mock.calls).toEqual(
        Array(times).fill([tx, "w-1"]),
      );
      expect(mockCountDriveFailure.mock.calls).toEqual(
        Array(times).fill([tx, "w-1"]),
      );
    },
  );
});
