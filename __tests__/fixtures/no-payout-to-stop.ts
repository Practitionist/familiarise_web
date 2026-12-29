/** For a mocked-database refund suite whose payments sit in no unsent payout: `payment-hold` with nothing to stop. The stop is pinned on real Postgres in `hand-refund-unsent-claim.db.test.ts`. */
import { vi } from "vitest";
export async function noPayoutToStop(): Promise<object> {
  return {
    ...(await vi.importActual<
      typeof import("../../lib/payments/payouts/payment-hold")
    >("../../lib/payments/payouts/payment-hold")),
    stopPayoutsForRefundTx: async () => undefined,
  };
}
