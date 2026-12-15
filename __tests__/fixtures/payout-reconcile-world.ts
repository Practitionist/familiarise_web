/**
 * Shared by the payout reconciler suites, which drive a sweep over a stale
 * payout against a stubbed RazorpayX status read.
 */

/** Answers every `fetch` with `response`, the shape the gateway client reads (`ok`, `status`, `json`). */
export function stubGatewayFetch(response: object): void {
  (global as unknown as { fetch: jest.Mock }).fetch = jest
    .fn()
    .mockResolvedValue(response);
}

/** Sets the RazorpayX credentials and returns the fingerprint of the debit account configured now, which a payout sent under it carries. */
export function configureDebitAccount(): string {
  process.env.RAZORPAY_KEY_ID = "k";
  process.env.RAZORPAY_SECRET = "s";
  process.env.RAZORPAYX_ACCOUNT_NUMBER = "acc";
  return jest
    .requireActual("../../lib/payments/payouts/razorpay-payouts")
    .debitAccountFingerprint();
}
