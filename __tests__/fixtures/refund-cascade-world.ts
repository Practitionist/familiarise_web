/**
 * Imported for its effect, ahead of `applyRefundCascade`: the ledger post, the
 * program, TDS, wallet, overage, referral, system-event, clawback-notice and
 * Sentry edges are doubles, and the exports are what a suite asserts on.
 */
import { vi } from "vitest";
const mockPostLedgerTxn = vi.hoisted(() => vi.fn());
export { mockPostLedgerTxn };
const mockReverseBookingUtilization = vi.hoisted(() => vi.fn());
export { mockReverseBookingUtilization };
const mockRecordTdsReversal = vi.hoisted(() => vi.fn());
export { mockRecordTdsReversal };
const mockWalletCredit = vi.hoisted(() => vi.fn());
export { mockWalletCredit };

vi.mock(
  "../../lib/payments/ledger/refund-reversal-basis",
  async () =>
    await vi.importActual<
      typeof import("../fixtures/no-refund-reversal-basis")
    >("../fixtures/no-refund-reversal-basis"),
);
vi.mock("../../lib/payments/ledger/post", () => ({
  postLedgerTxn: (...a: unknown[]) => mockPostLedgerTxn(...a),
}));
vi.mock("../../lib/api/organizations/program-helpers", () => ({
  reverseBookingUtilization: (...a: unknown[]) =>
    mockReverseBookingUtilization(...a),
}));
vi.mock("../../lib/payments/tax/tds-service", () => ({
  recordTdsReversal: (...a: unknown[]) => mockRecordTdsReversal(...a),
  recordOrgTdsReversal: vi.fn().mockResolvedValue(null),
}));
vi.mock("../../lib/api/organizations/wallet", () => ({
  walletCredit: (...a: unknown[]) => mockWalletCredit(...a),
}));
vi.mock("../../lib/payments/billing/overage-transitions", () => ({
  transitionOverage: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../../lib/referrals/service", () => ({
  reverseCreditsForPayment: vi.fn().mockResolvedValue(0),
}));
vi.mock("../../lib/enterprise/system-events", () => {
  const recordSystemError = vi.fn().mockResolvedValue(undefined);
  return {
    recordSystemError,
    recordSystemErrorSafe: recordSystemError,
    recordSystemEventSafe: vi.fn().mockResolvedValue(undefined),
  };
});
// The clawback notice has its own suite; the journal is what a cascade suite pins.
vi.mock("../../lib/payments/payouts/clawback-notifications", () => ({
  stageClawbackNotice: vi.fn(),
  stageRaisedClawback: vi.fn(),
}));
vi.mock("../../lib/observability/report", () => ({
  reportSentryError: vi.fn(),
  reportSentryMessage: vi.fn(),
}));
vi.mock("../../lib/prisma", () => ({ __esModule: true, default: {} }));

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
    refund: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
    payment: {
      findMany: vi.fn(async () => []),
      findUniqueOrThrow: vi.fn(async () => currentPayment()),
      findUnique: vi.fn(async () => currentPayment()),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    expertEarnings: {
      findMany: vi.fn().mockResolvedValue([]),
      update: vi.fn().mockResolvedValue({}),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    expertEarningsReversal: { create: vi.fn().mockResolvedValue({}) },
    organizationEarnings: {
      findMany: vi.fn().mockResolvedValue([]),
      update: vi.fn().mockResolvedValue({}),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    organizationPayout: { update: vi.fn().mockResolvedValue({}) },
    expertPayout: { update: vi.fn().mockResolvedValue({}) },
    organizationInvoice: {
      findUnique: vi.fn().mockResolvedValue(null),
      findMany: vi.fn().mockResolvedValue([]),
    },
    creditNote: { findUnique: vi.fn().mockResolvedValue(null) },
    consumerCreditNote: { findUnique: vi.fn().mockResolvedValue(null) },
    consumerInvoice: { findUnique: vi.fn().mockResolvedValue(null) },
    overageEvent: { findMany: vi.fn().mockResolvedValue([]) },
    // No session of the booking keeps its place in a programme's limit.
    bookingUtilization: { findFirst: vi.fn().mockResolvedValue(null) },
    orgAuditLog: { create: vi.fn().mockResolvedValue({}) },
    paymentLeg: { upsert: vi.fn().mockResolvedValue({}) },
    ledgerTransaction: {
      findUnique: vi.fn().mockResolvedValue(null),
      // No refund left pay with its payee.
      findMany: vi.fn().mockResolvedValue([]),
    },
    ledgerEntry: { findMany: vi.fn().mockResolvedValue([]) },
    organization: { findUnique: vi.fn().mockResolvedValue(null) },
    digitalProductPurchase: {
      findUnique: vi.fn().mockResolvedValue(null),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    ...overrides,
  };
}
