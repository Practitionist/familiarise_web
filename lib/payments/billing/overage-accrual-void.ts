/**
 * An extra charge an organisation pays, and what goes back of it. On an invoice line of its own it is a child payment
 * with one `OVERAGE_INVOICE_ACCRUAL` leg (`mintChildOverageAccrualPayment`): what is returned is a reversal leg beside
 * it, and a journal lowers what the organisation owes, the fee and the GST. On its booking's own payment it is a
 * surcharge and its GST on top of the price, and the booking's refund carries it (`plan-payers.ts`).
 */
import type { PaymentLegSource, Prisma } from "@prisma/client";

import { walletCredit } from "@/lib/api/organizations/wallet";
import type { Tx } from "@/lib/prisma";
import { AUDIT_ACTIONS } from "@/lib/enterprise/audit-actions";
import { recordSystemEventSafe } from "@/lib/enterprise/system-events";
import { ORG_CHARGE_OFF_BOOKING_KEY_PREFIX } from "@/lib/labels/money-labels";
import {
  hasBookingJournal,
  GIVEN_BACK_KEY_PREFIX,
  unreturnedPaise,
} from "@/lib/payments/billing/overage-base-carve";
import {
  postLedgerTxn,
  type AccountRef,
  type Posting,
} from "@/lib/payments/ledger/post";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";
import { prorate } from "@/lib/payments/utils/money";
import { formatCurrencyAmount } from "@/utils/formatting";

export const overageAccrualKey = (childPaymentId: string) =>
  `overage-accrual:${childPaymentId}`;
/** What is left before a cut only ever falls, so it names the cut. */
const overageAccrualOffKey = (childPaymentId: string, leftPaise: number) =>
  `overage-accrual-off:${childPaymentId}:${leftPaise}`;

export interface OrgCharge {
  overageEventId: string;
  paymentId: string;
  organizationId: string | null;
  sourceRef: string | null;
  /** The whole charge and the GST inside it. */
  chargedPaise: number;
  taxPaise: number;
  /** What earlier refunds and reversals left of it. */
  leftPaise: number;
  /** The invoice that was issued with it; null while it is unbilled or on a draft. */
  issuedInvoiceId: string | null;
}

/** The booking's extra charges with something left, each locked against the rollup and a draft's issue. */
export async function orgChargesOf(
  tx: Tx,
  parentPaymentId: string,
  events: Prisma.OverageEventWhereInput = {},
): Promise<OrgCharge[]> {
  const rows = await tx.overageEvent.findMany({
    where: {
      ...events,
      overageBehavior: "CHARGE_ORG",
      payment: {
        parentPaymentId,
        legs: { some: { source: "OVERAGE_INVOICE_ACCRUAL" } },
      },
    },
    // The part taken off a charge for sessions never held has an event of its own on the same payment.
    distinct: ["paymentId"],
    orderBy: { id: "asc" },
    select: { id: true, paymentId: true },
  });
  const charges: OrgCharge[] = [];
  for (const { id: overageEventId, paymentId } of rows) {
    if (!paymentId) continue;
    // The rollup stamps billableToOrgInvoiceId on this row, so whichever commits first is seen by the other.
    const locked = await tx.payment.updateMany({
      where: { id: paymentId, paymentStatus: "SUCCEEDED" },
      data: { updatedAt: new Date() },
    });
    if (locked.count === 0) continue;
    const child = await tx.payment.findUniqueOrThrow({
      where: { id: paymentId },
      select: {
        organizationId: true,
        taxAmountPaise: true,
        billableToOrgInvoiceId: true,
        legs: { select: { source: true, amountPaise: true, sourceRef: true } },
      },
    });
    const charge = child.legs.find(
      (leg) => leg.source === "OVERAGE_INVOICE_ACCRUAL",
    );
    const leftPaise = child.legs.reduce((sum, l) => sum + l.amountPaise, 0);
    if (!charge || leftPaise <= 0) continue;
    const invoiceId = child.billableToOrgInvoiceId;
    charges.push({
      overageEventId,
      paymentId,
      organizationId: child.organizationId,
      sourceRef: charge.sourceRef,
      chargedPaise: charge.amountPaise,
      taxPaise: child.taxAmountPaise,
      leftPaise,
      issuedInvoiceId:
        invoiceId && !(await lockDraft(tx, invoiceId)) ? invoiceId : null,
    });
  }
  return charges;
}

/** A no-op write on a draft, so a concurrent issue conflicts and re-reads its lines; false once it was issued. */
async function lockDraft(tx: Tx, invoiceId: string): Promise<boolean> {
  const draft = await tx.organizationInvoice.updateMany({
    where: { id: invoiceId, status: "DRAFT" },
    data: { totalPaise: { increment: 0 } },
  });
  return draft.count > 0;
}

/** What an organisation's note took off an issued invoice. */
export interface Credited {
  totalPaise: number;
  taxPaise: number;
}

/**
 * Takes a part of a charge off its accrual and the books. `credited` is what the
 * organisation's note took off an issued invoice; without one the part carries the GST billed or collected with it.
 */
export async function lowerOrgCharge(
  tx: Tx,
  charge: OrgCharge,
  paise: number,
  { credited }: { credited?: Credited } = {},
): Promise<void> {
  const taxOf = (left: number) =>
    prorate(charge.taxPaise, left, charge.chargedPaise, "round");
  const takenOff = {
    totalPaise: paise,
    taxPaise: taxOf(charge.leftPaise) - taxOf(charge.leftPaise - paise),
  };
  const { paymentId, organizationId, leftPaise } = charge;
  await tx.paymentLeg.upsert({
    where: {
      paymentId_source: {
        paymentId,
        source: "OVERAGE_INVOICE_ACCRUAL_REVERSAL",
      },
    },
    create: {
      paymentId,
      source: "OVERAGE_INVOICE_ACCRUAL_REVERSAL",
      amountPaise: -paise,
      sourceRef: charge.sourceRef,
    },
    update: { amountPaise: { decrement: paise } },
  });
  if (!organizationId) return;
  await postLedgerTxn(tx, {
    idempotencyKey: overageAccrualOffKey(paymentId, leftPaise),
    kind: "INVOICE_ISSUED",
    paymentId,
    description:
      "Extra charge past the limit no longer owed by the organisation",
    postings: returnedTo(
      { kind: "ORG_RECEIVABLE", organizationId },
      credited ?? takenOff,
    ),
  });
}

/** The fee and the GST a returned part gives up, against the account that gets it back. */
const returnedTo = (
  account: AccountRef,
  { totalPaise, taxPaise }: Credited,
): Posting[] => {
  const debits: Posting[] = [
    {
      account: { kind: "PLATFORM_FEE" },
      direction: "DEBIT",
      amountPaise: totalPaise - taxPaise,
    },
    {
      account: { kind: "GST_PAYABLE" },
      direction: "DEBIT",
      amountPaise: taxPaise,
    },
  ];
  return [
    { account, direction: "CREDIT", amountPaise: totalPaise },
    ...debits.filter((d) => d.amountPaise > 0),
  ];
};

/** Names for a person the charges an issued invoice still bills and no credit note could take off. */
export async function warnChargesStillBilled(
  tx: Tx,
  parentPaymentId: string,
  charges: { paymentId: string; invoiceId: string; paise: number }[],
): Promise<void> {
  if (charges.length === 0) return;
  await recordSystemEventSafe({
    db: tx,
    category: "PAYMENT",
    severity: "WARN",
    message: `OVERAGE_ACCRUAL_INVOICED: ${charges.length} extra charge(s) of refunded or reversed payment ${parentPaymentId} are still on an issued invoice; an administrator must decide`,
    context: {
      parentPaymentId,
      childPaymentIds: charges.map((c) => c.paymentId),
      invoiceIds: charges.map((c) => c.invoiceId),
      notCreditedPaise: charges.map((c) => c.paise),
    },
  });
}

/**
 * A booking reversed with no refund (its payment failed, or its sessions were removed) owes none of its uncollected
 * extra charges: each is taken off whole, and one on an issued invoice is named for a person.
 */
export async function voidReversedOverageAccruals(
  tx: Tx,
  params: { bookingUtilizationId: string; parentPaymentId: string },
): Promise<void> {
  const charges = await orgChargesOf(tx, params.parentPaymentId, {
    bookingUtilizationId: params.bookingUtilizationId,
    chargeStatus: { in: ["PENDING", "ACCRUED"] },
  });
  const stillBilled: Parameters<typeof warnChargesStillBilled>[2] = [];
  for (const charge of charges) {
    if (charge.issuedInvoiceId) {
      stillBilled.push({
        paymentId: charge.paymentId,
        invoiceId: charge.issuedInvoiceId,
        paise: charge.leftPaise,
      });
    } else {
      await lowerOrgCharge(tx, charge, charge.leftPaise);
    }
  }
  await warnChargesStillBilled(tx, params.parentPaymentId, stillBilled);
}
