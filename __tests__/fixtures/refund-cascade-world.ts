/**
 * Imported for its effect, ahead of `applyRefundCascade`: the ledger post, the
 * program, TDS, wallet, overage, referral, system-event, clawback-notice and
 * Sentry edges are doubles, and the exports are what a suite asserts on.
 */
export const mockPostLedgerTxn = jest.fn();
export const mockReverseBookingUtilization = jest.fn();
export const mockRecordTdsReversal = jest.fn();
export const mockWalletCredit = jest.fn();

jest.mock("../../lib/payments/ledger/refund-reversal-basis", () =>
  jest.requireActual("../fixtures/no-refund-reversal-basis"),
);
jest.mock("../../lib/payments/ledger/post", () => ({
  postLedgerTxn: (...a: unknown[]) => mockPostLedgerTxn(...a),
}));
jest.mock("../../lib/api/organizations/program-helpers", () => ({
  reverseBookingUtilization: (...a: unknown[]) =>
    mockReverseBookingUtilization(...a),
}));
jest.mock("../../lib/payments/tax/tds-service", () => ({
  recordTdsReversal: (...a: unknown[]) => mockRecordTdsReversal(...a),
  recordOrgTdsReversal: jest.fn().mockResolvedValue(null),
}));
jest.mock("../../lib/api/organizations/wallet", () => ({
  walletCredit: (...a: unknown[]) => mockWalletCredit(...a),
}));
jest.mock("../../lib/payments/billing/overage-transitions", () => ({
  transitionOverage: jest.fn().mockResolvedValue(undefined),
}));
jest.mock("../../lib/referrals/service", () => ({
  reverseCreditsForPayment: jest.fn().mockResolvedValue(0),
}));
jest.mock("../../lib/enterprise/system-events", () => {
  const recordSystemError = jest.fn().mockResolvedValue(undefined);
  return {
    recordSystemError,
    recordSystemErrorSafe: recordSystemError,
    recordSystemEventSafe: jest.fn().mockResolvedValue(undefined),
  };
});
// The clawback notice has its own suite; the journal is what a cascade suite pins.
jest.mock("../../lib/payments/payouts/clawback-notifications", () => ({
  stageClawbackNotice: jest.fn(),
  stageRaisedClawback: jest.fn(),
}));
jest.mock("../../lib/observability/report", () => ({
  reportSentryError: jest.fn(),
  reportSentryMessage: jest.fn(),
}));
jest.mock("../../lib/prisma", () => ({ __esModule: true, default: {} }));

/**
 * The transaction `applyRefundCascade` runs on, with every model it can touch
 * answering as for a payment with no invoice, no payout and no overage, so a
 * suite fails on an assertion and never on a missing method. `overrides`
 * replace whole models.
 */
export function refundCascadeTx(
  currentPayment: () => unknown,
  overrides: Record<string, unknown> = {},
) {
  return {
    refund: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    payment: {
      findUniqueOrThrow: jest.fn(async () => currentPayment()),
      findUnique: jest.fn(async () => currentPayment()),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    expertEarnings: {
      findMany: jest.fn().mockResolvedValue([]),
      update: jest.fn().mockResolvedValue({}),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    expertEarningsReversal: { create: jest.fn().mockResolvedValue({}) },
    organizationEarnings: {
      findMany: jest.fn().mockResolvedValue([]),
      update: jest.fn().mockResolvedValue({}),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    organizationPayout: { update: jest.fn().mockResolvedValue({}) },
    expertPayout: { update: jest.fn().mockResolvedValue({}) },
    organizationInvoice: { findUnique: jest.fn().mockResolvedValue(null) },
    creditNote: { findUnique: jest.fn().mockResolvedValue(null) },
    consumerCreditNote: { findUnique: jest.fn().mockResolvedValue(null) },
    consumerInvoice: { findUnique: jest.fn().mockResolvedValue(null) },
    overageEvent: { findMany: jest.fn().mockResolvedValue([]) },
    orgAuditLog: { create: jest.fn().mockResolvedValue({}) },
    paymentLeg: { upsert: jest.fn().mockResolvedValue({}) },
    ledgerTransaction: { findUnique: jest.fn().mockResolvedValue(null) },
    ledgerEntry: { findMany: jest.fn().mockResolvedValue([]) },
    organization: { findUnique: jest.fn().mockResolvedValue(null) },
    digitalProductPurchase: {
      findUnique: jest.fn().mockResolvedValue(null),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    ...overrides,
  };
}
