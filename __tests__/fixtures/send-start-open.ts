/**
 * For a mocked-database suite whose subject is not the send-start mark: `payout-controls` with every
 * gateway request allowed to start. The mark itself is pinned on real Postgres in the database tier.
 */
export function sendStartsOpen(): object {
  const actual = jest.requireActual(
    "../../lib/payments/payouts/payout-controls",
  );
  const start = async () => ({ kind: "start", at: new Date() });
  return {
    ...actual,
    markExpertSendStarting: start,
    markOrgSendStarting: start,
  };
}
