/**
 * For a mocked-database suite whose subject is not the payout locks: `payout-controls` with every gateway
 * request allowed to start and the mint's controls read without the send-start lock or the settings row's
 * share lock. Both are pinned on real Postgres in the database tier.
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
  };
}
