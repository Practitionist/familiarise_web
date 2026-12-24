/**
 * @vitest-environment node
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { runAsRegisteredPlatform } from "../fixtures/gst-registered";
import {
  invoiceRefundDebits,
  postInvoiceIssuedJournal,
} from "@/lib/payments/billing/org-invoice-journal";
import type { Posting, postLedgerTxn } from "@/lib/payments/ledger/post";
import type { Tx } from "@/lib/prisma";
import { txDouble } from "../fixtures/tx-double.vt";

const mockPost = await vi.hoisted(async () => {
  const { postLedgerTxn } = await import("@/lib/payments/ledger/post");
  return vi.fn<
    (
      ...args: Parameters<typeof postLedgerTxn>
    ) => ReturnType<typeof postLedgerTxn>
  >();
});
vi.mock("../../lib/payments/ledger/post", () => ({
  postLedgerTxn: (...args: Parameters<typeof postLedgerTxn>) =>
    mockPost(...args),
}));

const invoice = {
  organizationId: "org1",
  subtotalPaise: 100_000,
  igstPaise: 18_000,
  cgstPaise: 0,
  sgstPaise: 0,
  totalPaise: 118_000,
  billedPayments: [] as { id: string }[],
};

function makeTx(issued: unknown, note: unknown = null): Tx {
  return txDouble({
    organizationInvoice: { findUniqueOrThrow: vi.fn(async () => invoice) },
    ledgerTransaction: { findUnique: vi.fn(async () => issued) },
    creditNote: { findUnique: vi.fn(async () => note) },
  });
}

const net = (postings: Posting[], kind: string) =>
  postings
    .filter((p) => p.account.kind === kind)
    .reduce(
      (s, p) => s + (p.direction === "DEBIT" ? p.amountPaise : -p.amountPaise),
      0,
    );

beforeEach(() => {
  mockPost.mockReset();
});

describe("org invoice issue journal", () => {
  it("books receivable, fee and GST at issue", async () => {
    expect(await postInvoiceIssuedJournal(makeTx(null), "inv1")).toBe("POSTED");
    const issue = mockPost.mock.calls[0][1];
    expect(issue.idempotencyKey).toBe("invoice-issued:inv1");
    expect(net(issue.postings, "ORG_RECEIVABLE")).toBe(118_000);
    expect(net(issue.postings, "PLATFORM_FEE")).toBe(-100_000);
    expect(net(issue.postings, "GST_PAYABLE")).toBe(-18_000);
  });

  it("never posts for an invoice that bills bookings (their journals booked the GST)", async () => {
    const tx = makeTx(null);
    invoice.billedPayments = [{ id: "pay1" }];
    try {
      expect(await postInvoiceIssuedJournal(tx, "inv1")).toBe("BILLS_BOOKINGS");
    } finally {
      invoice.billedPayments = [];
    }
    expect(mockPost).not.toHaveBeenCalled();
  });

  it("a refund past the s.34(2) cutoff keeps the GST: the whole amount comes off the fee", async () => {
    const commercialNote = { igstPaise: 0, cgstPaise: 0, sgstPaise: 0 };
    const debits = await invoiceRefundDebits(
      makeTx({ id: "txn" }, commercialNote),
      {
        invoiceId: "inv1",
        organizationId: "org1",
        amountPaise: 59_000,
        creditNoteId: "cn1",
      },
    );
    expect(net(debits, "PLATFORM_FEE")).toBe(59_000);
    expect(net(debits, "GST_PAYABLE")).toBe(0);

    const taxNote = { igstPaise: 9_000, cgstPaise: 0, sgstPaise: 0 };
    const inTime = await invoiceRefundDebits(makeTx({ id: "txn" }, taxNote), {
      invoiceId: "inv1",
      organizationId: "org1",
      amountPaise: 59_000,
      creditNoteId: "cn2",
    });
    expect(net(inTime, "PLATFORM_FEE")).toBe(50_000);
    expect(net(inTime, "GST_PAYABLE")).toBe(9_000);
  });

  it("flags wallet-collected CHARGE_ORG overage surcharge missing GST_PAYABLE (#2005)", async () => {
    const prismaClient = (await import("@/lib/prisma")).default;
    const { orgInvoiceGstFindings } =
      await import("../../scripts/reconcile/tax-and-clawback-steps");
    const invSpy = vi
      .spyOn(prismaClient.organizationInvoice, "findMany")
      .mockResolvedValueOnce([] as never);
    const entrySpy = vi
      .spyOn(prismaClient.ledgerEntry, "findMany")
      .mockResolvedValueOnce([
        {
          direction: "CREDIT",
          amountPaise: 18_000,
          transaction: { paymentId: "pay-wallet-1" },
        },
      ] as never);
    const paySpy = vi
      .spyOn(prismaClient.payment, "findMany")
      .mockResolvedValueOnce([
        { id: "pay-wallet-1", taxAmountPaise: 22_500 },
      ] as never);
    const overageSpy = vi
      .spyOn(prismaClient.overageEvent, "findMany")
      .mockResolvedValueOnce([
        {
          id: "oe-wallet-1",
          surchargePaise: 25_000,
          paymentId: "pay-wallet-1",
          programAssignment: {
            program: {
              contract: {
                organizationId: "org-1",
                organization: { dataResidencyRegion: "IN" },
              },
            },
          },
        },
      ] as never);

    try {
      const findings = await orgInvoiceGstFindings("org-1");
      expect(findings).toHaveLength(1);
      expect(findings[0]).toMatchObject({
        kind: "ORG_INVOICE_GST_MISMATCH",
        organizationId: "org-1",
        paymentId: "pay-wallet-1",
        expectedPaise: 22_500,
        actualPaise: 18_000,
        deltaPaise: -4_500,
      });
    } finally {
      invSpy.mockRestore();
      entrySpy.mockRestore();
      paySpy.mockRestore();
      overageSpy.mockRestore();
    }
  });
});

// Org-funded rails and GST on surcharges exist only for a GST-registered platform.
runAsRegisteredPlatform();
