/**
 * @vitest-environment node
 */

/**
 * Shared refund credit-note minting (#776 / #778 §D). `mintRefundCreditNote` is
 * called from BOTH applyRefundCascade (app/cron) and the gateway-refund webhook,
 * so it must be idempotent on refundId (one CN per refund, no duplicate, no
 * burned sequence number) and a no-op for non-invoiced payments. Mocked tx.
 */

import { describe, expect, it, vi } from "vitest";
vi.mock("../../lib/enterprise/system-events", () => {
  const recordSystemError = vi.fn().mockResolvedValue(undefined);
  const recordSystemEvent = vi.fn().mockResolvedValue(undefined);
  return {
    recordSystemError,
    recordSystemEvent,
    recordSystemErrorSafe: recordSystemError,
    recordSystemEventSafe: recordSystemEvent,
  };
});

import {
  mintInvoiceRefundCreditNote,
  mintRefundCreditNote,
} from "@/lib/payments/operations/refund";
import { runOnRealMoney } from "../fixtures/gst-registered";

runOnRealMoney();

function mockTx(opts: {
  payment: {
    id: string;
    amountPaise: number;
    organizationId: string | null;
    billableToOrgInvoiceId: string | null;
    createdAt?: Date;
    legs: Array<{ source: string; amountPaise: number }>;
  } | null;
  existingCreditNote?: { id: string } | null;
  invoice?: Record<string, unknown> | null;
  invoiceStatus?: string;
}) {
  const creditNoteCreate = vi.fn().mockImplementation(async function () {
    return { id: "cn-new" };
  });
  const invoice = opts.invoice ?? {
    id: "inv1",
    status: opts.invoiceStatus ?? "ISSUED",
    providerPaymentOrderId: "order_old_amount",
    invoiceNumber: "ACME-2026-0001",
    issuedAt: new Date("2027-02-01T00:00:00.000Z"),
    subtotalPaise: 1000,
    totalPaise: 1180,
    igstPaise: 0,
    cgstPaise: 90,
    sgstPaise: 90,
  };
  return {
    _invoice: invoice,
    _creditNoteCreate: creditNoteCreate,
    $executeRaw: vi.fn().mockResolvedValue(1),
    payment: { findUnique: vi.fn().mockResolvedValue(opts.payment) },
    creditNote: {
      findUnique: vi.fn().mockResolvedValue(opts.existingCreditNote ?? null),
      findFirst: vi.fn().mockResolvedValue(opts.existingCreditNote ?? null),
      create: creditNoteCreate,
      // #1582 C-P0-01 — the cumulative cap reads what was already issued.
      aggregate: vi
        .fn()
        .mockResolvedValue({ _sum: { totalPaise: null, subtotalPaise: null } }),
    },
    // No line of its own tax: the invoice's one rate covers every booking.
    invoiceLineItem: { findFirst: vi.fn().mockResolvedValue(null) },
    organizationInvoice: {
      updateMany: vi.fn(
        async ({
          where,
          data,
        }: {
          where: { id: string; status: { in: string[] } };
          data: { providerPaymentOrderId: null };
        }) => {
          if (
            where.id !== invoice.id ||
            !where.status.in.includes(String(invoice.status))
          ) {
            return { count: 0 };
          }
          invoice.providerPaymentOrderId = data.providerPaymentOrderId;
          return { count: 1 };
        },
      ),
      findUnique: vi.fn().mockResolvedValue(invoice),
    },
    organization: {
      findUnique: vi.fn().mockResolvedValue({
        id: "org1",
        slug: "acme",
        invoiceNumberPrefix: "ACME",
      }),
    },
    orgCreditNoteCounter: {
      upsert: vi.fn().mockResolvedValue({ nextSeq: 2 }),
    },
  };
}

// Tax-inclusive, as the leg-sum trigger forces: ₹10 base + ₹1.80 GST.
const INVOICED_PAYMENT = {
  id: "p1",
  amountPaise: 1180,
  taxAmountPaise: 180,
  organizationId: "org1",
  billableToOrgInvoiceId: "inv1",
  createdAt: new Date(),
  legs: [{ source: "INVOICE_ACCRUAL", amountPaise: 1180 }],
};

describe("mintRefundCreditNote", () => {
  it.each(["ISSUED", "OVERDUE"])(
    "mints a credit and preserves gateway recovery of an %s invoice",
    async (invoiceStatus) => {
      const tx = mockTx({ payment: INVOICED_PAYMENT, invoiceStatus });
      const res = await mintRefundCreditNote(tx as never, {
        paymentId: "p1",
        refundId: "ref1",
        amountPaise: 1180,
        reason: "test",
      });
      expect(res.creditNoteId).toBe("cn-new");
      expect(tx._creditNoteCreate).toHaveBeenCalledTimes(1);
      const data = tx._creditNoteCreate.mock.calls[0][0].data;
      expect(data.refundId).toBe("ref1");
      expect(data.invoiceId).toBe("inv1");
      // A full refund of a ₹11.80 booking reverses its own ₹1.80 GST, never more.
      expect(data.subtotalPaise).toBe(1000);
      expect(data.cgstPaise).toBe(90);
      expect(data.sgstPaise).toBe(90);
      expect(data.igstPaise).toBe(0);
      expect(data.totalPaise).toBe(1180);
      // #789 — the prefix is capped so the number satisfies CGST Rule 53's
      // 16-character limit; "ACME-CN-2026-0001" (17 chars) was itself a breach.
      expect(data.creditNoteNumber).toBe("ACM-CN-2026-0001");
      expect(data.creditNoteNumber.length).toBeLessThanOrEqual(16);
      expect(tx._invoice.providerPaymentOrderId).toBe("order_old_amount");
      expect(tx.organizationInvoice.updateMany).not.toHaveBeenCalled();
    },
  );

  it("#776 — does NOT mint a credit note against a DRAFT invoice", async () => {
    const tx = mockTx({
      payment: INVOICED_PAYMENT,
      invoice: {
        id: "inv1",
        status: "DRAFT",
        issuedAt: null,
        totalPaise: 1180,
        igstPaise: 0,
        cgstPaise: 90,
        sgstPaise: 90,
      },
    });
    const res = await mintRefundCreditNote(tx as never, {
      paymentId: "p1",
      refundId: "ref1",
      amountPaise: 1000,
      reason: "test",
    });
    expect(res.creditNoteId).toBeNull();
    expect(tx._creditNoteCreate).not.toHaveBeenCalled();
  });

  it("is idempotent — returns the existing note and does NOT create a second", async () => {
    const tx = mockTx({
      payment: INVOICED_PAYMENT,
      existingCreditNote: { id: "cn-existing" },
    });
    const res = await mintRefundCreditNote(tx as never, {
      paymentId: "p1",
      refundId: "ref1",
      amountPaise: 1000,
      reason: "test",
    });
    expect(res.creditNoteId).toBe("cn-existing");
    expect(tx._creditNoteCreate).not.toHaveBeenCalled();
    expect(tx.orgCreditNoteCounter.upsert).not.toHaveBeenCalled();
    expect(tx.organizationInvoice.updateMany).not.toHaveBeenCalled();
  });

  it("is a no-op for a non-invoiced payment", async () => {
    const tx = mockTx({
      payment: {
        ...INVOICED_PAYMENT,
        billableToOrgInvoiceId: null,
        organizationId: null,
      },
    });
    const res = await mintRefundCreditNote(tx as never, {
      paymentId: "p1",
      refundId: "ref1",
      amountPaise: 1000,
      reason: "test",
    });
    expect(res.creditNoteId).toBeNull();
    expect(tx._creditNoteCreate).not.toHaveBeenCalled();
  });

  it("is a no-op when no invoice-accrual legs are present", async () => {
    const tx = mockTx({
      payment: {
        ...INVOICED_PAYMENT,
        legs: [{ source: "CARD", amountPaise: 1000 }],
      },
    });
    const res = await mintRefundCreditNote(tx as never, {
      paymentId: "p1",
      refundId: "ref1",
      amountPaise: 1000,
      reason: "test",
    });
    expect(res.creditNoteId).toBeNull();
    expect(tx._creditNoteCreate).not.toHaveBeenCalled();
  });
});

describe("cumulative credit-note cap (#1582 C-P0-01)", () => {
  it("clamps the second of two ₹600 notes on a ₹1000 invoice to ₹400 and refuses a third", async () => {
    const issued: { totalPaise: number; subtotalPaise: number }[] = [];
    const tx = mockTx({
      payment: null,
      invoice: {
        id: "inv1",
        organizationId: "org1",
        status: "ISSUED",
        invoiceNumber: "ACME-2026-0001",
        issuedAt: new Date("2027-02-01T00:00:00.000Z"),
        subtotalPaise: 84_746,
        totalPaise: 100_000,
        igstPaise: 0,
        cgstPaise: 7_627,
        sgstPaise: 7_627,
      },
    });
    tx.creditNote.aggregate.mockImplementation(async function () {
      return {
        _sum: {
          totalPaise: issued.reduce((a, b) => a + b.totalPaise, 0),
          subtotalPaise: issued.reduce((a, b) => a + b.subtotalPaise, 0),
          unreversedTaxPaise: 0,
        },
      };
    });
    tx._creditNoteCreate.mockImplementation(async ({ data }) => {
      issued.push(data);
      return { id: `cn-${issued.length}` };
    });
    const mint = (refundId: string) =>
      mintInvoiceRefundCreditNote(tx as never, {
        invoiceId: "inv1",
        gatewayRefundId: refundId,
        amountPaise: 60_000,
        reason: "test",
      });

    const first = await mint("ref1");
    const second = await mint("ref2");
    const third = await mint("ref3");

    expect(first).toMatchObject({ creditNoteId: "cn-1", totalPaise: 60_000 });
    expect(second).toMatchObject({ creditNoteId: "cn-2", totalPaise: 40_000 });
    expect(issued.map((n) => n.totalPaise)).toEqual([60_000, 40_000]);
    const clamped = tx._creditNoteCreate.mock.calls[1][0].data;
    expect(clamped.subtotalPaise + clamped.cgstPaise + clamped.sgstPaise).toBe(
      40_000,
    );
    expect(third).toEqual({ creditNoteId: null, outcome: "FULLY_CREDITED" });
    expect(tx._creditNoteCreate).toHaveBeenCalledTimes(2);
  });

  it("splits an odd paisa of tax as the invoice did, and notes in stages never pass either head", async () => {
    // ₹10.00 plus ₹1.81 GST, intra-state: CGST ₹0.90, SGST ₹0.91.
    const issued: {
      totalPaise: number;
      subtotalPaise: number;
      cgstPaise: number;
      sgstPaise: number;
    }[] = [];
    const tx = mockTx({
      payment: null,
      invoice: {
        id: "inv1",
        organizationId: "org1",
        status: "ISSUED",
        invoiceNumber: "ACME-2026-0002",
        issuedAt: new Date("2026-05-01T00:00:00.000Z"),
        subtotalPaise: 1000,
        totalPaise: 1181,
        igstPaise: 0,
        cgstPaise: 90,
        sgstPaise: 91,
      },
    });
    const sum = (key: keyof (typeof issued)[number]) =>
      issued.reduce((a, n) => a + n[key], 0);
    tx.creditNote.aggregate.mockImplementation(async function () {
      return {
        _sum: {
          totalPaise: sum("totalPaise"),
          subtotalPaise: sum("subtotalPaise"),
          unreversedTaxPaise: 0,
          cgstPaise: sum("cgstPaise"),
          sgstPaise: sum("sgstPaise"),
        },
      };
    });
    tx._creditNoteCreate.mockImplementation(async ({ data }) => {
      issued.push(data);
      return { id: `cn-${issued.length}` };
    });
    const mint = (refundId: string, amountPaise: number) =>
      mintInvoiceRefundCreditNote(tx as never, {
        invoiceId: "inv1",
        gatewayRefundId: refundId,
        amountPaise,
        reason: "test",
      });

    await mint("ref1", 1181);
    expect(issued[0]).toMatchObject({ cgstPaise: 90, sgstPaise: 91 });

    issued.length = 0;
    for (const [i, part] of [393, 393, 395].entries()) {
      await mint(`part-${i}`, part);
      expect(sum("cgstPaise")).toBeLessThanOrEqual(90);
      expect(sum("sgstPaise")).toBeLessThanOrEqual(91);
    }
    expect({ cgst: sum("cgstPaise"), sgst: sum("sgstPaise") }).toEqual({
      cgst: 90,
      sgst: 91,
    });
  });

  it("rounds a pro-rata tax share of exactly x.5p up, as integer arithmetic does", async () => {
    // 102 × 31 / 204 = 15.5p, but the double 102 × (31 / 204) lands just below it.
    const tx = mockTx({
      payment: null,
      invoice: {
        id: "inv1",
        organizationId: "org1",
        status: "ISSUED",
        invoiceNumber: "ACME-2026-0001",
        issuedAt: new Date("2027-02-01T00:00:00.000Z"),
        subtotalPaise: 173,
        totalPaise: 204,
        igstPaise: 31,
        cgstPaise: 0,
        sgstPaise: 0,
      },
    });
    await mintInvoiceRefundCreditNote(tx as never, {
      invoiceId: "inv1",
      gatewayRefundId: "rfnd_half",
      amountPaise: 102,
      reason: "half",
    });
    expect(tx._creditNoteCreate.mock.calls[0][0].data).toMatchObject({
      igstPaise: 16,
      subtotalPaise: 86,
      totalPaise: 102,
    });
  });

  it("credits a member-paid overage base to the paisa and reverses no tax", async () => {
    const tx = mockTx({
      payment: null,
      invoice: {
        id: "inv1",
        organizationId: "org1",
        status: "ISSUED",
        invoiceNumber: "ACME-2026-0001",
        issuedAt: new Date("2027-02-01T00:00:00.000Z"),
        subtotalPaise: 100_000,
        totalPaise: 118_000,
        igstPaise: 0,
        cgstPaise: 9_000,
        sgstPaise: 9_000,
      },
    });

    await mintInvoiceRefundCreditNote(tx as never, {
      invoiceId: "inv1",
      overageEventId: "oe_exact",
      supplyPaymentId: "p1",
      untaxedPaise: 103,
      reason: "overage base paid by the member",
    });

    expect(tx._creditNoteCreate.mock.calls[0][0].data).toMatchObject({
      isCommercial: true,
      reason: "overage base paid by the member",
      subtotalPaise: 103,
      cgstPaise: 0,
      sgstPaise: 0,
      totalPaise: 103,
      unreversedTaxPaise: 0,
    });
  });
});
