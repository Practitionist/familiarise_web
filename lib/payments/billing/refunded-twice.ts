/**
 * A gateway refund can return money that had already gone back as credit: a later invoice used it, or staff sent it by
 * bank transfer. The invoice it paid is then due again for the part that went out twice.
 */
import { AUDIT_ACTIONS } from "@/lib/enterprise/audit-actions";
import { recordSystemEventSafe } from "@/lib/enterprise/system-events";
import {
  type CreditNotices,
  stageRefundedTwiceNotices,
} from "@/lib/payments/billing/credit-notices";
import {
  invoiceOutstandingPaise,
  readCreditUses,
} from "@/lib/payments/billing/invoice-balance";
import { payReopenedWithCredit } from "@/lib/payments/billing/invoice-credit";
import {
  reopenInvoiceTx,
  type SettledOrgInvoice,
} from "@/lib/payments/billing/org-invoice-settlement";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";
import type { Tx } from "@/lib/prisma";
import { formatCurrencyAmount } from "@/utils/formatting";

export interface RefundOnCredit {
  /** The invoice's money is still with us, as another invoice's payment or as what is due again: it is not refunded. */
  staysOpen: boolean;
  /** Set when the invoice asks for something again; sent after commit. */
  notices: CreditNotices | null;
  /** Set when other unused credit paid that at once. */
  settled: SettledOrgInvoice | null;
}

const inr = (paise: number) => formatCurrencyAmount(paise, SETTLEMENT_CURRENCY);

/** Run once per gateway refund, in the transaction that booked it, before the invoice may read as refunded. */
export async function billRefundedTwice(
  tx: Tx,
  invoice: {
    id: string;
    organizationId: string;
    invoiceNumber: string;
    status: string;
  },
  refund: {
    refundId: string;
    /** What the refund booked against the invoice; no more than this can have gone out twice. */
    amountPaise: number;
    /** What the invoice asked for before this refund. */
    owedBeforePaise: number;
  },
): Promise<RefundOnCredit> {
  const { id: invoiceId, organizationId, invoiceNumber } = invoice;
  const { refundId } = refund;
  const { given, sent } = (await readCreditUses(tx, [invoiceId]))(invoiceId);
  const wentPaise = [...given, ...sent].reduce(
    (sum, use) => sum + use.amountPaise,
    0,
  );
  const twicePaise = Math.min(
    refund.amountPaise,
    (await invoiceOutstandingPaise(tx, invoiceId)) - refund.owedBeforePaise,
    wentPaise,
  );
  if (twicePaise <= 0) {
    return { staysOpen: wentPaise > 0, notices: null, settled: null };
  }
  const due =
    (await reopenInvoiceTx(tx, invoiceId)) ||
    invoice.status === "ISSUED" ||
    invoice.status === "OVERDUE";
  const settled = due
    ? await payReopenedWithCredit(tx, { organizationId, invoiceId })
    : null;
  const owedPaise = await invoiceOutstandingPaise(tx, invoiceId);
  const outcome =
    owedPaise > 0 ? "so it is due again" : "and other credit covers it";
  const context = { invoiceId, refundId, twicePaise, owedPaise };
  await tx.orgAuditLog.create({
    data: {
      organizationId,
      actorOrgMembershipId: null,
      category: "INVOICE",
      action: AUDIT_ACTIONS.INVOICE.INVOICE_REFUNDED_TWICE,
      description: `${inr(twicePaise)} of invoice ${invoiceNumber} was refunded after it had already gone back as credit, ${outcome}`,
      details: context,
    },
  });
  await recordSystemEventSafe({
    db: tx,
    organizationId,
    category: "INVOICE",
    severity: "WARN",
    message: `INVOICE_CREDIT_REFUNDED_TWICE: refund ${refundId} of invoice ${invoiceNumber} returned ${inr(twicePaise)} that had already gone back as credit, ${outcome}`,
    context,
  });
  const notices = await stageRefundedTwiceNotices(tx, organizationId, {
    refundId,
    invoiceId,
    invoiceNumber,
    twicePaise,
    owedPaise,
    credit: { given, sent },
  });
  return { staysOpen: true, notices, settled };
}
