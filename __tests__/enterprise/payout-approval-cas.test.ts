/**
 * @jest-environment node
 */

/**
 * Payout approval CAS (money-hardening pass).
 *
 * approvePayout/rejectPayout used to be check-then-act: two concurrent admin
 * actions (approve ∥ reject) both read PENDING, reject committed (earnings
 * released, payout CANCELLED), and approve's unconditional update overwrote
 * CANCELLED → APPROVED — an approved payout with no backing earnings that the
 * cron then pays while the freed earnings re-batch: double pay.
 *
 * Under test:
 *   - approve claims via updateMany WHERE status = PENDING; a lost claim
 *     surfaces the current state in the thrown error and never writes;
 *   - reject claims the payout INSIDE the same tx as the earnings release,
 *     so an interleaved approve either loses cleanly or we never touch the
 *     earnings.
 */
jest.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    expertPayout: {
      findUnique: jest.fn(),
      updateMany: jest.fn(),
    },
    expertEarnings: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
    user: { count: jest.fn() },
    systemEvent: { create: jest.fn() },
    $transaction: jest.fn(),
  },
}));
jest.mock("../../lib/redis", () => ({
  acquireLock: jest.fn().mockResolvedValue("tok"),
  releaseLock: jest.fn().mockResolvedValue(undefined),
  isMockRedis: jest.fn().mockReturnValue(false),
  checkRedisHealth: jest.fn().mockResolvedValue(true),
  isRedisCircuitOpen: jest.fn().mockReturnValue(false),
}));

import prisma from "../../lib/prisma";
import {
  approvePayout,
  PayoutMakerCheckerError,
  rejectPayout,
} from "../../lib/payments/payouts/payout-service";
import { PayoutExpertPausedError } from "../../lib/payments/payouts/payout-controls";

/** The Prisma surface approve/reject touch in these tests. */
interface ApprovalPrismaMock {
  expertPayout: {
    findUnique: jest.Mock;
    updateMany: jest.Mock;
  };
  expertEarnings: { updateMany: jest.Mock };
  user: { count: jest.Mock };
  systemEvent: { create: jest.Mock };
  $transaction: jest.Mock;
}

// Single seam over the generated client (repo-wide mock idiom).
const cp = prisma as unknown as ApprovalPrismaMock;

/** The payout as approvePayout reads it before its claim. */
const payoutRead = (createdBy: string | null, paused = false) => ({
  createdBy,
  expertProfileId: "cprof_1",
  expertProfile: { payoutsPausedAt: paused ? new Date() : null },
});

/** The expert row approval reads again under its lock, in the claim's transaction. */
const lockedExpert = { payoutsPausedAt: null as Date | null };

beforeEach(() => {
  jest.clearAllMocks();
  delete process.env.PAYOUT_MAKER_CHECKER_REQUIRED;
  cp.systemEvent.create.mockResolvedValue({ id: "se_1" });
  lockedExpert.payoutsPausedAt = null;
  cp.$transaction.mockImplementation((fn: (tx: unknown) => Promise<unknown>) =>
    fn({
      $queryRaw: async () => [{ ...lockedExpert }],
      expertPayout: cp.expertPayout,
    }),
  );
});

describe("approvePayout CAS", () => {
  test("claims PENDING atomically and stamps the approver", async () => {
    cp.expertPayout.findUnique.mockResolvedValueOnce(payoutRead("SYSTEM_CRON"));
    cp.expertPayout.updateMany.mockResolvedValueOnce({ count: 1 });

    await approvePayout("payout_1", "admin_1");

    expect(cp.expertPayout.updateMany).toHaveBeenCalledWith({
      where: { id: "payout_1", status: "PENDING" },
      data: expect.objectContaining({
        status: "APPROVED",
        approvedBy: "admin_1",
      }),
    });
  });

  test("a lost claim throws with the CURRENT state and writes nothing else", async () => {
    cp.expertPayout.findUnique.mockResolvedValueOnce(payoutRead("SYSTEM_CRON"));
    // A concurrent reject won: the row is already CANCELLED.
    cp.expertPayout.updateMany.mockResolvedValueOnce({ count: 0 });
    cp.expertPayout.findUnique.mockResolvedValueOnce({
      status: "CANCELLED",
    });

    await expect(approvePayout("payout_1", "admin_1")).rejects.toThrow(
      /current status: CANCELLED/,
    );
    // Exactly one write was attempted (the losing claim) — no follow-up
    // unconditional update may exist.
    expect(cp.expertPayout.updateMany).toHaveBeenCalledTimes(1);
  });

  test("a paused expert's payout is refused before any write", async () => {
    cp.expertPayout.findUnique.mockResolvedValueOnce(
      payoutRead("SYSTEM_CRON", true),
    );

    await expect(approvePayout("payout_1", "admin_1")).rejects.toBeInstanceOf(
      PayoutExpertPausedError,
    );
    expect(cp.expertPayout.updateMany).not.toHaveBeenCalled();
  });
});

describe("approvePayout maker-checker (#1902)", () => {
  test("rejects self-approval with PayoutMakerCheckerError (403) when two ADMINs are active", async () => {
    cp.expertPayout.findUnique.mockResolvedValueOnce(payoutRead("admin_1"));
    cp.user.count.mockResolvedValueOnce(2);

    await expect(approvePayout("payout_1", "admin_1")).rejects.toThrow(
      PayoutMakerCheckerError,
    );
    expect(cp.expertPayout.updateMany).not.toHaveBeenCalled();
  });

  test("allows solo-admin bootstrap self-approval when one ADMIN is active and emits WARN SystemEvent", async () => {
    cp.expertPayout.findUnique.mockResolvedValueOnce(payoutRead("admin_solo"));
    cp.user.count.mockResolvedValueOnce(1);
    cp.expertPayout.updateMany.mockResolvedValueOnce({ count: 1 });

    await approvePayout("payout_1", "admin_solo");

    // A banned ADMIN is not an active one.
    expect(cp.user.count).toHaveBeenCalledWith({
      where: { role: "ADMIN", banned: false },
    });
    expect(cp.expertPayout.updateMany).toHaveBeenCalledWith({
      where: { id: "payout_1", status: "PENDING" },
      data: expect.objectContaining({
        status: "APPROVED",
        approvedBy: "admin_solo",
      }),
    });
    expect(cp.systemEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          category: "PAYOUT",
          severity: "WARN",
          message: expect.stringContaining("PAYOUT_SOLO_ADMIN_SELF_APPROVAL"),
        }),
      }),
    );
  });
});

describe("rejectPayout CAS", () => {
  test("claims the payout inside the same tx as the earnings release", async () => {
    const tx = {
      expertPayout: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }).mockName("claim"),
        findUnique: jest.fn(),
      },
      expertEarnings: {
        updateMany: jest.fn().mockResolvedValue({ count: 2 }),
      },
      ledgerTransaction: { findMany: jest.fn().mockResolvedValue([]) },
    };
    cp.$transaction.mockImplementationOnce(
      async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx),
    );

    await rejectPayout("payout_1", "duplicate batch");

    // Claim FIRST (PENDING → CANCELLED), release SECOND, one tx.
    const order = tx.expertPayout.updateMany.mock.invocationCallOrder[0];
    const releaseOrder =
      tx.expertEarnings.updateMany.mock.invocationCallOrder[0];
    expect(order).toBeLessThan(releaseOrder);
    expect(tx.expertPayout.updateMany).toHaveBeenCalledWith({
      where: { id: "payout_1", status: "PENDING" },
      data: { status: "CANCELLED", failureReason: "duplicate batch" },
    });
    expect(tx.expertEarnings.updateMany).toHaveBeenCalledWith({
      where: { payoutId: "payout_1", status: "BATCHED" },
      data: { payoutId: null, status: "READY" },
    });
  });

  test("a lost claim aborts WITHOUT releasing any earnings", async () => {
    const tx = {
      expertPayout: {
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        findUnique: jest.fn().mockResolvedValue({ status: "APPROVED" }),
      },
      expertEarnings: { updateMany: jest.fn() },
    };
    cp.$transaction.mockImplementationOnce(
      async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx),
    );

    await expect(rejectPayout("payout_1", "late")).rejects.toThrow(
      /cannot be rejected/,
    );
    expect(tx.expertEarnings.updateMany).not.toHaveBeenCalled();
  });
});
