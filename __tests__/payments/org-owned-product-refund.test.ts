/**
 * @jest-environment node
 */

/**
 * A full refund of an organisation's product sale through the shared refund
 * cascade (`applyRefundCascade`, the step every refund door ends in), with no
 * change to refund code: the organisation's OWNER earning is reversed, the
 * buyer's entitlement is revoked, and the `refund:<id>` journal balances and
 * mirrors the BOOKING journal (₹500 + 18% GST, default 20% fee).
 */

const mockPostLedgerTxn = jest.fn();

jest.mock("../../lib/payments/ledger/refund-reversal-basis", () =>
  jest.requireActual("../fixtures/no-refund-reversal-basis"),
);
jest.mock("../../lib/payments/ledger/post", () => ({
  postLedgerTxn: (...a: unknown[]) => mockPostLedgerTxn(...a),
}));
jest.mock("../../lib/api/organizations/program-helpers", () => ({
  reverseBookingUtilization: jest.fn(),
}));
jest.mock("../../lib/payments/tax/tds-service", () => ({
  recordTdsReversal: jest.fn(),
  recordOrgTdsReversal: jest.fn().mockResolvedValue(null),
}));
jest.mock("../../lib/api/organizations/wallet", () => ({
  walletCredit: jest.fn(),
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
jest.mock("../../lib/payments/payouts/clawback-notifications", () => ({
  stageClawbackNotice: jest.fn(),
  stageRaisedClawback: jest.fn(),
}));
jest.mock("../../lib/observability/report", () => ({
  reportSentryError: jest.fn(),
  reportSentryMessage: jest.fn(),
}));
jest.mock("../../lib/prisma", () => ({ __esModule: true, default: {} }));

import type { Posting } from "../../lib/payments/ledger/post";
import { applyRefundCascade } from "../../lib/payments/operations/refund";

const PAYMENT_ID = "pay-dp-org";
const REFUND_ID = "refund-dp-1";
const ORG = "org_a";
const GROSS = 50_000;
const TAX = 9_000;
const CHARGED = GROSS + TAX;
const FEE = 10_000;
const ORG_SHARE = GROSS - FEE;

function paymentRow() {
  return {
    id: PAYMENT_ID,
    appointmentId: null,
    paymentIntent: "order_dp_1",
    amountPaise: CHARGED,
    originalAmountPaise: GROSS,
    taxAmountPaise: TAX,
    createdAt: new Date(),
    organizationId: null,
    billingAccountId: null,
    billableToOrgInvoiceId: null,
    parentPaymentId: null,
    refundOwedKey: null,
    legs: [
      {
        id: "leg-1",
        source: "CARD",
        amountPaise: CHARGED,
        sourceRef: "order_dp_1",
      },
    ],
    earnings: [],
    organizationEarnings: [
      {
        id: "oe-1",
        organizationId: ORG,
        consultantProfileId: null,
        role: "OWNER",
        grossAmountPaise: GROSS,
        platformFeePaise: FEE,
        orgSharePaise: ORG_SHARE,
        consultantSharePaise: 0,
        refundedAmountPaise: 0,
        status: "PENDING",
        orgPayoutId: null,
        orgPayout: null,
      },
    ],
    bookingUtilization: null,
    appointment: null,
    refunds: [],
    disputes: [],
  };
}

function txStub() {
  const payment = paymentRow();
  return {
    refund: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    payment: {
      findUniqueOrThrow: jest.fn(async () => payment),
      findUnique: jest.fn(async () => payment),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    consultantEarnings: {
      findMany: jest.fn().mockResolvedValue([]),
      update: jest.fn().mockResolvedValue({}),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    organizationEarnings: {
      findMany: jest.fn().mockResolvedValue([]),
      update: jest.fn().mockResolvedValue({}),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      findUnique: jest.fn().mockResolvedValue(null),
    },
    organizationPayout: { update: jest.fn().mockResolvedValue({}) },
    consultantPayout: { update: jest.fn().mockResolvedValue({}) },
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
    recordingPurchase: {
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
    digitalProductPurchase: {
      findUnique: jest.fn().mockResolvedValue({ id: "dpp-1" }),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
  };
}

function postings(): Posting[] {
  expect(mockPostLedgerTxn).toHaveBeenCalledTimes(1);
  return mockPostLedgerTxn.mock.calls[0][1].postings as Posting[];
}

beforeEach(() => {
  jest.clearAllMocks();
  mockPostLedgerTxn.mockResolvedValue({ id: "txn-1" });
});

describe("a full refund of an organisation's product sale", () => {
  it("reverses the organisation's earning, revokes the entitlement and balances the journal", async () => {
    const tx = txStub();
    await applyRefundCascade(tx as never, {
      paymentId: PAYMENT_ID,
      refundId: REFUND_ID,
      amountPaise: CHARGED,
      reason: "buyer asked for a refund",
    });

    // The buyer loses access: the purchase found by its payment goes REFUNDED.
    expect(tx.digitalProductPurchase.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          paymentId: PAYMENT_ID,
          status: "SUCCEEDED",
        }),
        data: expect.objectContaining({ status: "REFUNDED" }),
      }),
    );
    // The organisation's owner earning is reversed in full by CAS.
    const orgReversal = tx.organizationEarnings.updateMany.mock.calls.find(
      ([args]: [{ where: { id?: string } }]) => args.where.id === "oe-1",
    );
    expect(orgReversal?.[0]).toMatchObject({
      where: { id: "oe-1" },
      data: expect.objectContaining({ refundedAmountPaise: ORG_SHARE }),
    });
    expect(tx.consultantEarnings.updateMany).not.toHaveBeenCalled();

    expect(mockPostLedgerTxn.mock.calls[0][1]).toEqual(
      expect.objectContaining({
        idempotencyKey: `refund:${REFUND_ID}`,
        kind: "REFUND",
        paymentId: PAYMENT_ID,
      }),
    );
    const lines = postings();
    const total = (direction: "DEBIT" | "CREDIT") =>
      lines
        .filter((p) => p.direction === direction)
        .reduce((s, p) => s + p.amountPaise, 0);
    expect(total("DEBIT")).toBe(total("CREDIT"));
    expect(total("DEBIT")).toBe(CHARGED);
    const debit = (kind: string) =>
      lines
        .filter((p) => p.direction === "DEBIT" && p.account.kind === kind)
        .reduce((s, p) => s + p.amountPaise, 0);
    expect(debit("ORG_PAYABLE")).toBe(ORG_SHARE);
    expect(
      lines.find((p) => p.account.kind === "ORG_PAYABLE")?.account,
    ).toMatchObject({ organizationId: ORG });
    expect(debit("GST_PAYABLE")).toBe(TAX);
    expect(debit("PLATFORM_FEE")).toBe(FEE);
    expect(debit("CONSULTANT_PAYABLE")).toBe(0);
  });
});
