/**
 * @vitest-environment node
 */

/**
 * A clawback raised on a completed consultant payout is always written to that
 * payout row before its journal is posted.
 */

import { beforeEach, expect, it, vi } from "vitest";
const postLedgerTxn = vi.hoisted(() =>
  vi.fn(async function (..._a: unknown[]) {
    return { id: "ltx_1" };
  }),
);
vi.mock("../../lib/payments/ledger/post", () => ({
  postLedgerTxn: (...a: unknown[]) => postLedgerTxn(...a),
}));
vi.mock("../../lib/payments/payouts/clawback-notifications", () => ({
  stageRaisedClawback: vi.fn(async () => undefined),
}));
vi.mock("../../lib/observability/report", () => ({
  reportSentryError: vi.fn(),
}));
vi.mock("../../lib/enterprise/system-events", () => ({
  recordSystemErrorSafe: vi.fn(async () => undefined),
}));

import {
  applyPaidConsultantClawbacks,
  type PendingConsultantClawback,
} from "../../lib/payments/payouts/paid-consultant-clawback";
import type { Tx } from "../../lib/prisma";

const owed = () =>
  new Map<string, PendingConsultantClawback>([
    [
      "po_1",
      {
        expertProfileId: "cprof_1",
        netAmountPaise: 40_000,
        clawbackInitiatedAt: null,
      },
    ],
  ]);
const input = { refundId: "rf_1", reason: "refund after payout" };

beforeEach(() => vi.clearAllMocks());

it("adds the clawback to the payout row and stamps when it began", async () => {
  const update = vi.fn(async function (_a: unknown) {
    return {};
  });
  const tx = { expertPayout: { update } } as unknown as Tx;

  await expect(applyPaidConsultantClawbacks(tx, owed(), input)).resolves.toBe(
    true,
  );

  expect(update).toHaveBeenCalledWith({
    where: { id: "po_1" },
    data: {
      clawbackAmountPaise: { increment: 40_000 },
      clawbackInitiatedAt: expect.any(Date),
    },
  });
  expect(postLedgerTxn).toHaveBeenCalledTimes(1);
});

it("never posts the journal when the payout row cannot be written", async () => {
  const tx = {} as unknown as Tx;

  await expect(
    applyPaidConsultantClawbacks(tx, owed(), input),
  ).rejects.toBeInstanceOf(TypeError);
  expect(postLedgerTxn).not.toHaveBeenCalled();
});
