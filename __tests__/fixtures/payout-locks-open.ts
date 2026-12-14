/**
 * For a mocked-database suite whose subject is not the payout locks: `payout-controls` with every gateway
 * request allowed to start and the mint run without the send-start lock, the settings row's share lock or the
 * expert row's share lock, the claim's clock read from the process (faked where a test fakes it), and no last
 * brake read before the request. All are pinned on real Postgres in the database tier.
 */
export function payoutLocksOpen(): object {
  const actual = jest.requireActual(
    "../../lib/payments/payouts/payout-controls",
  );
  const start = async () => ({ kind: "start", at: new Date() });
  return {
    ...actual,
    markExpertSendStarting: start,
    markOrgSendStarting: start,
    readPayoutControlsForMint: (tx: unknown) => actual.readPayoutControls(tx),
    lockExpertRowForShare: async () => undefined,
    databaseNow: async () => new Date(),
    lastBrakeCheck: () => async () => undefined,
  };
}
