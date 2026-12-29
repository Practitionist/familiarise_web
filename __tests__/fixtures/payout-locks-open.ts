/**
 * For a mocked-database suite whose subject is not the payout locks: `payout-controls` with every gateway
 * request allowed to start and the mint run without the send-start lock, the settings row's share lock or the
 * expert's and the payments' share locks, the claim's clock read from the process (faked where a test fakes it), and no last
 * brake read before the request. All are pinned on real Postgres in the database tier.
 */
import { vi } from "vitest";
export async function payoutLocksOpen(): Promise<object> {
  const actual = await vi.importActual<
    typeof import("../../lib/payments/payouts/payout-controls")
  >("../../lib/payments/payouts/payout-controls");
  const start = async () => ({ kind: "start", at: new Date() });
  return {
    ...actual,
    markExpertSendStarting: start,
    markOrgSendStarting: start,
    readPayoutControlsForMint: (
      tx: Parameters<typeof actual.readPayoutControls>[0],
    ) => actual.readPayoutControls(tx),
    lockExpertRowForShare: async () => undefined,
    lockPaymentsForMint: async () => undefined,
    databaseNow: async () => new Date(),
    lastBrakeCheck: () => async () => undefined,
  };
}
