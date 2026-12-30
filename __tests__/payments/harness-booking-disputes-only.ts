/**
 * For a suite whose disputes are all on a booking's payment: no payment id names an organisation's receipt, no event
 * carries a bank fee, and no top-up hold waits for the verdict. Those are proved on stored rows, in
 * `receipt-disputes.db.test.ts`, `dispute-fees.db.test.ts` and `owed-already-held-hold.db.test.ts`. A suite imports
 * it first; it imports nothing itself.
 */
import { vi } from "vitest";

vi.doMock("../../lib/payments/receipt-dispute", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../lib/payments/receipt-dispute")
  >()),
  recordReceiptDispute: async () => null,
  updateReceiptDispute: async () => null,
  heldReceiptCaptures: async () => [],
}));
vi.doMock("../../lib/payments/dispute-fee", () => ({
  recordDisputeFee: async () => undefined,
  followDisputeFeeFaults: async () => ({ moved: 0, errors: [] }),
  unbookedDisputeFees: async () => new Set<string>(),
}));
vi.doMock("../../lib/backoffice/top-up-hold", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../lib/backoffice/top-up-hold")
  >()),
  releaseTopUpHoldsAfterDisputeTx: async () => undefined,
}));
