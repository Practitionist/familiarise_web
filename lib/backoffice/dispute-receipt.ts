/** What an operator sees a dispute is about when no booking's payment carries it; the list and the detail share it. */
import type { Prisma } from "@prisma/client";

import type { DisputeReceipt } from "./money-list-schemas";

export const DISPUTE_RECEIPT_SELECT = {
  organization: { select: { id: true, name: true } },
  walletTopUp: { select: { gatewayPaymentId: true } },
  invoiceReceipt: {
    select: {
      reference: true,
      invoice: { select: { invoiceNumber: true } },
    },
  },
  parkedCapture: { select: { gatewayPaymentId: true } },
} satisfies Prisma.DisputeSelect;

/** Null for a dispute on a booking's payment. */
export function disputeReceiptOf(
  row: Prisma.DisputeGetPayload<{ select: typeof DISPUTE_RECEIPT_SELECT }>,
): DisputeReceipt | null {
  const { organization, walletTopUp, invoiceReceipt, parkedCapture } = row;
  if (walletTopUp) {
    return {
      kind: "WALLET_TOP_UP",
      organization,
      invoiceNumber: null,
      gatewayPaymentId: walletTopUp.gatewayPaymentId,
    };
  }
  if (invoiceReceipt) {
    return {
      kind: "INVOICE",
      organization,
      invoiceNumber: invoiceReceipt.invoice.invoiceNumber,
      gatewayPaymentId: invoiceReceipt.reference,
    };
  }
  return parkedCapture
    ? {
        kind: "HELD_PAYMENT",
        organization,
        invoiceNumber: null,
        gatewayPaymentId: parkedCapture.gatewayPaymentId,
      }
    : null;
}

/** The disputed money in an operator's words. */
export function disputeReceiptText(receipt: DisputeReceipt): string {
  switch (receipt.kind) {
    case "WALLET_TOP_UP":
      return "Money added to a wallet";
    case "INVOICE":
      return `Payment for invoice ${receipt.invoiceNumber ?? ""}`.trim();
    case "HELD_PAYMENT":
      return "A payment we hold to refund";
  }
}
