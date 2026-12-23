/**
 * @vitest-environment node
 */

/**
 * The ledger audit hands wallet drift to its caller as soon as the wallet step
 * finishes, so a run cut off in a later step has already acted on it.
 */

import { describe, expect, it, vi } from "vitest";
vi.mock("../../lib/cron/with-cron-lock", async () => ({
  LONG_JOB_TTL_MS: 1,
  withCronLock: (
    await vi.importActual<typeof import("../fixtures/lock-mocks.vt")>(
      "../fixtures/lock-mocks.vt",
    )
  ).runWithLease,
}));

const programAssignmentFindMany = vi.hoisted(() =>
  vi.fn(async (_a: unknown) => {
    throw new Error("cut off");
  }),
);
const db = vi.hoisted(() => ({
  ledgerReconciliationReport: {
    findFirst: async () => null,
    create: async ({
      data,
    }: {
      data: { scope: string; summary: unknown; findings: unknown };
    }) => ({
      ...data,
      id: "rep_1",
      runAt: new Date(),
      durationMs: 0,
      isBalanced: false,
    }),
    update: vi.fn(async function (_a: unknown) {
      return {
        id: "rep_1",
        runAt: new Date(),
        durationMs: 0,
        isBalanced: false,
      };
    }),
  },
  billingAccount: {
    findMany: async () => [
      {
        id: "ba_1",
        walletBalancePaise: 500,
        ownerOrgId: "org_1",
        currency: "INR",
      },
    ],
  },
  ledgerAccount: { findMany: async () => [] },
  ledgerEntry: { groupBy: async () => [] },
  programAssignment: {
    findMany: (a: unknown) => programAssignmentFindMany(a),
  },
  $executeRaw: async () => 0,
  $transaction: (fn: (tx: unknown) => unknown) => fn(db),
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  get default() {
    return db;
  },
}));

import { runReconcileLedgers } from "../../scripts/reconcile/reconcile-ledgers";

describe("runReconcileLedgers onWalletDrift", () => {
  it("reports wallet drift before a later step fails", async () => {
    const onWalletDrift = vi.fn(async () => undefined);

    await expect(
      runReconcileLedgers({ scope: "full", onWalletDrift }),
    ).rejects.toThrow("cut off");

    expect(onWalletDrift).toHaveBeenCalledWith("rep_1", [
      expect.objectContaining({
        kind: "WALLET_BALANCE_DRIFT",
        billingAccountId: "ba_1",
        expectedPaise: 0,
        actualPaise: 500,
      }),
    ]);
    expect(programAssignmentFindMany).toHaveBeenCalled();
    expect(db.ledgerReconciliationReport.update).toHaveBeenCalledWith({
      where: { id: "rep_1" },
      data: expect.objectContaining({
        isBalanced: false,
        summary: expect.objectContaining({
          status: "FAILED",
          error: "cut off",
        }),
        findings: [expect.objectContaining({ billingAccountId: "ba_1" })],
      }),
    });
  });
});
