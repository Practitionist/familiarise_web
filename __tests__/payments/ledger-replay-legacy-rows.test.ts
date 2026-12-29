/**
 * @vitest-environment node
 */

// Invariant: a journal already stored by a legitimately replayed writer (top-up refund, parked
// capture, wallet adjustment), read back with its kind, null links and bigint lines in storage
// order, compares equal to today's identical replay from that writer and posts nothing.

import { expect, it, vi } from "vitest";
vi.mock("@/lib/observability/report", () => ({
  noteReportedFault: vi.fn(),
  reportSentryError: vi.fn(),
  reportSentryMessage: vi.fn(),
}));

import { adjustWallet } from "@/lib/api/organizations/wallet";
import {
  postUnappliedInvoiceReceipt,
  postUnappliedReceipt,
} from "@/lib/payments/ledger/unapplied-receipts";
import { ledgerAccountId } from "@/lib/payments/ledger/post";
import { bookTopUpRefund } from "@/lib/payments/operations/wallet-refund";
import type { Tx } from "@/lib/prisma";

const id = ledgerAccountId;
const clearing = id({ kind: "GATEWAY_CLEARING" });

/** A row as `findUnique` returns it: the links the writer passed, null for the rest. */
function storedRow(
  kind: string,
  links: { paymentId?: string; invoiceId?: string },
  lines: [string, "DEBIT" | "CREDIT", number][],
) {
  return {
    id: "ltxn_legacy",
    kind,
    paymentId: links.paymentId ?? null,
    invoiceId: links.invoiceId ?? null,
    payoutId: null,
    entries: lines.map(([accountId, direction, amountPaise]) => ({
      accountId,
      direction,
      amountPaise: BigInt(amountPaise),
    })),
  };
}

function txWith(stored: ReturnType<typeof storedRow>) {
  return {
    billingAccount: {
      findUniqueOrThrow: vi
        .fn()
        .mockResolvedValue({ ownerOrgId: "org_1", walletBalancePaise: 50_000 }),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    ledgerAccount: { createMany: vi.fn() },
    ledgerTransaction: {
      findUnique: vi.fn().mockResolvedValue(stored),
      findFirst: vi.fn().mockResolvedValue(stored),
      create: vi.fn(),
    },
  };
}

it("a top-up refund journal replayed by the same gateway refund posts nothing", async () => {
  const tx = txWith(
    storedRow("TOPUP_REFUND", {}, [
      [clearing, "CREDIT", 9_000],
      [id({ kind: "WALLET", organizationId: "org_1" }), "DEBIT", 9_000],
    ]),
  );

  const result = await bookTopUpRefund(tx as unknown as Tx, {
    topUp: {
      billingAccountId: "ba_1",
      amountPaise: 10_000,
      clientIdempotencyKey: "we_1",
    },
    refundId: "rfnd_1",
    amountPaise: 9_000,
  });

  expect(result).toEqual({
    booked: false,
    clawbackPaise: 0,
    shortfallPaise: 0,
  });
  expect(tx.ledgerTransaction.create).not.toHaveBeenCalled();
  expect(tx.billingAccount.updateMany).not.toHaveBeenCalled();
});

it("a parked capture's journal replayed by another capture door posts nothing", async () => {
  const tx = txWith(
    storedRow("UNAPPLIED_RECEIPT", { paymentId: "pmt_1" }, [
      [id({ kind: "UNAPPLIED_RECEIPTS" }), "CREDIT", 118_000],
      [clearing, "DEBIT", 118_000],
    ]),
  );

  await expect(
    postUnappliedReceipt(tx as unknown as Tx, {
      paymentId: "pmt_1",
      capturedPaise: 118_000,
    }),
  ).resolves.toBeUndefined();
  expect(tx.ledgerTransaction.create).not.toHaveBeenCalled();
});

it("a parked org-invoice capture replayed for the same invoice posts nothing", async () => {
  const tx = txWith(
    storedRow("UNAPPLIED_RECEIPT", { invoiceId: "inv_1" }, [
      [clearing, "DEBIT", 59_000],
      [id({ kind: "UNAPPLIED_RECEIPTS" }), "CREDIT", 59_000],
    ]),
  );

  await expect(
    postUnappliedInvoiceReceipt(tx as unknown as Tx, {
      gatewayPaymentId: "pay_1",
      invoiceId: "inv_1",
      capturedPaise: 59_000,
    }),
  ).resolves.toBe(false);
  expect(tx.ledgerTransaction.create).not.toHaveBeenCalled();
});

it("a wallet adjustment replayed with its key and amount posts nothing and moves no cache", async () => {
  const tx = txWith(
    storedRow("WALLET_ADJUSTMENT", {}, [
      [id({ kind: "WALLET", organizationId: "org_1" }), "DEBIT", 500],
      [id({ kind: "PLATFORM_FEE" }), "CREDIT", 500],
    ]),
  );

  await expect(
    adjustWallet(tx as unknown as Tx, {
      billingAccountId: "ba_1",
      amountPaise: -500,
      idempotencyKey: "k-legacy",
      description: "a different operator note",
    }),
  ).resolves.toMatchObject({ replayed: true });
  expect(tx.ledgerTransaction.create).not.toHaveBeenCalled();
  expect(tx.billingAccount.updateMany).not.toHaveBeenCalled();
});
