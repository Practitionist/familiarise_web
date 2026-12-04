/**
 * @jest-environment node
 */

/**
 * A clawback raised on a completed consultant payout is always written to that
 * payout row before its journal is posted.
 */

const postLedgerTxn = jest.fn(async (..._a: unknown[]) => ({ id: "ltx_1" }));
jest.mock("../../lib/payments/ledger/post", () => ({
  postLedgerTxn: (...a: unknown[]) => postLedgerTxn(...a),
}));
jest.mock("../../lib/payments/payouts/clawback-notifications", () => ({
  stageRaisedClawback: jest.fn(async () => undefined),
}));
jest.mock("../../lib/observability/report", () => ({
  reportSentryError: jest.fn(),
}));
jest.mock("../../lib/enterprise/system-events", () => ({
  recordSystemErrorSafe: jest.fn(async () => undefined),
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
        consultantProfileId: "cprof_1",
        netAmountPaise: 40_000,
        clawbackInitiatedAt: null,
      },
    ],
  ]);
const input = { refundId: "rf_1", reason: "refund after payout" };

beforeEach(() => jest.clearAllMocks());

it("adds the clawback to the payout row and stamps when it began", async () => {
  const update = jest.fn(async (_a: unknown) => ({}));
  const tx = { consultantPayout: { update } } as unknown as Tx;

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
