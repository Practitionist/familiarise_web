/**
 * @vitest-environment node
 */

/**
 * A full refund of an organisation's product sale through the shared refund
 * cascade (`applyRefundCascade`, the step every refund door ends in), with no
 * change to refund code: the organisation's OWNER earning is reversed, the
 * buyer's entitlement is revoked, and the `refund:<id>` journal balances and
 * mirrors the BOOKING journal (₹500 + 18% GST, default 20% fee).
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("../../lib/payments/payouts/payment-hold", async () =>
  (
    await vi.importActual<typeof import("../fixtures/no-payout-to-stop")>(
      "../fixtures/no-payout-to-stop",
    )
  ).noPayoutToStop(),
);
import {
  mockPostLedgerTxn,
  refundCascadeTx,
} from "../fixtures/refund-cascade-world";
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
        expertProfileId: null,
        role: "OWNER",
        grossAmountPaise: GROSS,
        platformFeePaise: FEE,
        orgSharePaise: ORG_SHARE,
        expertSharePaise: 0,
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
  return refundCascadeTx(() => payment, {
    organizationEarnings: {
      findMany: vi.fn().mockResolvedValue([]),
      update: vi.fn().mockResolvedValue({}),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      findUnique: vi.fn().mockResolvedValue(null),
    },
    digitalProductPurchase: {
      findUnique: vi.fn().mockResolvedValue({ id: "dpp-1" }),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
  });
}

function postings(): Posting[] {
  expect(mockPostLedgerTxn).toHaveBeenCalledTimes(1);
  return mockPostLedgerTxn.mock.calls[0][1].postings as Posting[];
}

beforeEach(() => {
  vi.clearAllMocks();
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
    const orgReversal = (
      tx.organizationEarnings.updateMany.mock.calls as [
        { where: { id?: string } },
      ][]
    ).find(([args]: [{ where: { id?: string } }]) => args.where.id === "oe-1");
    expect(orgReversal?.[0]).toMatchObject({
      where: { id: "oe-1" },
      data: expect.objectContaining({ refundedAmountPaise: ORG_SHARE }),
    });
    expect(tx.expertEarnings.updateMany).not.toHaveBeenCalled();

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
    expect(debit("EXPERT_PAYABLE")).toBe(0);
  });
});
