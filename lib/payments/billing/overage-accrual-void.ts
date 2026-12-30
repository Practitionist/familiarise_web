/**
 * An extra charge an organisation pays, and what goes back of it. On an invoice line of its own it is a child payment
 * with one `OVERAGE_INVOICE_ACCRUAL` leg (`mintChildOverageAccrualPayment`): what is returned is a reversal leg beside
 * it. On its booking's own payment it is a surcharge and its GST on top of the price: what is returned comes off that
 * payment. Both post a journal that lowers what the organisation owes, the fee and the GST.
 */
import type { PaymentLegSource, Prisma } from "@prisma/client";

import { walletCredit } from "@/lib/api/organizations/wallet";
import type { Tx } from "@/lib/prisma";
import { AUDIT_ACTIONS } from "@/lib/enterprise/audit-actions";
import { recordSystemEventSafe } from "@/lib/enterprise/system-events";
import { ORG_CHARGE_OFF_BOOKING_KEY_PREFIX } from "@/lib/labels/money-labels";
import {
  hasBookingJournal,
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
/** The event of sessions never held, split off the charge whose id comes next in the key. */
export const NEVER_HELD_KEY_PREFIX = "removed:";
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
  /** Set when it sits on its booking's own payment. */
  onBooking?: {
    leg: "WALLET" | "OVERAGE_INVOICE_ACCRUAL";
    billingAccountId: string | null;
    /** The part of the booking's own price the charge moved onto its leg. */
    basePaise: number;
  };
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

/** The charge an event belongs to: the part split off for sessions never held keeps the charge it came from. */
const chargeOf = (event: { id: string; batchKey: string | null }): string =>
  event.batchKey?.startsWith(NEVER_HELD_KEY_PREFIX)
    ? event.batchKey.split(":")[1]
    : event.id;

/**
 * What the refunds since a charge's own last credit took of it, once sessions never held were credited on the
 * booking's payment: a credit makes up what earlier refunds left of its own charge, never of one still standing. A
 * charge credited whole still weighs in the payment, so the next credit also counts what later refunds took of that.
 * Null when nothing was credited.
 */
async function returnedSinceCredit(
  tx: Tx,
  bookingPaymentId: string,
  chargeId: string,
  booking: { amountPaise: number; refundedPaise: number },
): Promise<number | null> {
  const credits = await tx.ledgerTransaction.findMany({
    where: {
      paymentId: bookingPaymentId,
      idempotencyKey: { startsWith: ORG_CHARGE_OFF_BOOKING_KEY_PREFIX },
    },
    orderBy: [{ postedAt: "asc" }, { id: "asc" }],
    select: {
      idempotencyKey: true,
      entries: {
        where: { direction: "CREDIT" },
        select: { amountPaise: true },
      },
    },
  });
  if (credits.length === 0) return null;
  const events = await tx.overageEvent.findMany({
    where: {
      overageBehavior: "CHARGE_ORG",
      bookingUtilization: { paymentId: bookingPaymentId },
      OR: [{ paymentId: null }, { paymentId: bookingPaymentId }],
    },
    select: {
      id: true,
      batchKey: true,
      basePaise: true,
      marginalPaise: true,
      creditNotes: {
        where: { overageRefundId: null },
        select: { unreversedTaxPaise: true },
      },
    },
  });
  /** For each charge: its weight in the payment, and `refunded` at its last credit. */
  const charges = new Map<
    string,
    { weight: number; at: number; whole: boolean }
  >();
  const chargeAt = (id: string) => {
    const charge = charges.get(id) ?? { weight: 0, at: 0, whole: false };
    charges.set(id, charge);
    return charge;
  };
  for (const e of events) {
    chargeAt(chargeOf(e)).weight += e.marginalPaise - e.basePaise;
  }
  const cuts = credits.flatMap(({ idempotencyKey, entries }) => {
    const event = events.find((e) => idempotencyKey.endsWith(e.id));
    if (!event) return [];
    // The GST a note leaves out came off the payment too.
    const offPaise = [
      ...entries.map((e) => e.amountPaise),
      ...event.creditNotes.map((n) => n.unreversedTaxPaise),
    ].reduce((sum, paise) => sum + paise, 0);
    const sharePaise = event.marginalPaise - event.basePaise - offPaise;
    return [{ event, offPaise, sharePaise }];
  });
  /** What a credit of this charge answers for: itself, and every charge already credited whole. */
  const answersFor = (id: string) => [
    chargeAt(id),
    ...[...charges].flatMap(([other, c]) =>
      c.whole && other !== id ? [c] : [],
    ),
  ];
  // Replayed from the first credit. `refunded` is the part of every rupee on the payment that refunds had taken by then.
  let amountPaise = cuts.reduce(
    (sum, c) => sum + c.offPaise,
    booking.amountPaise,
  );
  let unplacedPaise = booking.refundedPaise;
  let refunded = 0;
  for (const { event, offPaise, sharePaise } of cuts) {
    const answered = answersFor(chargeOf(event));
    const weight = answered.reduce((sum, c) => sum + c.weight, 0);
    const before = answered.reduce((sum, c) => sum + c.weight * c.at, 0);
    const now = (sharePaise + before) / weight;
    unplacedPaise -= (now - refunded) * amountPaise;
    refunded = now;
    for (const c of answered) c.at = now;
    amountPaise -= offPaise;
    const own = chargeAt(chargeOf(event));
    own.weight -= offPaise;
    own.whole = chargeOf(event) === event.id;
  }
  refunded += Math.max(0, unplacedPaise) / amountPaise;
  return Math.round(
    answersFor(chargeId).reduce(
      (sum, c) => sum + c.weight * (refunded - c.at),
      0,
    ),
  );
}

/** A charge on its booking's own payment, with what the booking's refunds left of it. Null when nothing is left. */
export async function chargeOnBooking(
  tx: Tx,
  bookingPaymentId: string,
  event: {
    id: string;
    basePaise: number;
    surchargePaise: number;
    marginalPaise: number;
  },
): Promise<OrgCharge | null> {
  const chargedPaise = event.marginalPaise - event.basePaise;
  const unreturned = await unreturnedPaise(tx, bookingPaymentId);
  const { legs, ...booking } = await tx.payment.findUniqueOrThrow({
    where: { id: bookingPaymentId },
    select: {
      amountPaise: true,
      organizationId: true,
      billingAccountId: true,
      billableToOrgInvoiceId: true,
      legs: { select: { source: true } },
    },
  });
  const leg = (["WALLET", "OVERAGE_INVOICE_ACCRUAL"] as const).find((source) =>
    legs.some((l) => l.source === source),
  );
  const returnedPaise = await returnedSinceCredit(
    tx,
    bookingPaymentId,
    event.id,
    {
      amountPaise: booking.amountPaise,
      refundedPaise: booking.amountPaise - unreturned,
    },
  );
  const leftPaise =
    returnedPaise === null
      ? prorate(chargedPaise, unreturned, booking.amountPaise)
      : Math.max(0, chargedPaise - returnedPaise);
  if (!leg || leftPaise <= 0) return null;
  const invoiceId = leg === "WALLET" ? null : booking.billableToOrgInvoiceId;
  return {
    overageEventId: event.id,
    paymentId: bookingPaymentId,
    organizationId: booking.organizationId,
    sourceRef: null,
    chargedPaise,
    taxPaise: chargedPaise - event.surchargePaise,
    leftPaise,
    issuedInvoiceId:
      invoiceId && !(await lockDraft(tx, invoiceId)) ? invoiceId : null,
    onBooking: {
      leg,
      billingAccountId: booking.billingAccountId,
      basePaise: event.basePaise,
    },
  };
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
 * Takes a part of a charge off its accrual, or its booking's payment, and the books. `credited` is what the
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
  if (charge.onBooking) {
    await lowerChargeOnBooking(
      tx,
      charge,
      charge.onBooking,
      takenOff,
      credited,
    );
    return;
  }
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

/** The same on the booking's own payment: its amount, GST and leg fall, and a wallet gets the money back. */
async function lowerChargeOnBooking(
  tx: Tx,
  charge: OrgCharge,
  { leg, billingAccountId, basePaise }: NonNullable<OrgCharge["onBooking"]>,
  takenOff: Credited,
  credited?: Credited,
): Promise<void> {
  const { paymentId, organizationId } = charge;
  const { totalPaise: paise, taxPaise } = takenOff;
  let account: AccountRef = { kind: "ORG_RECEIVABLE", organizationId };
  if (leg === "WALLET") {
    if (!billingAccountId) {
      throw new Error(`Payment ${paymentId} has a wallet leg and no wallet`);
    }
    // The wallet before the booking, the order a refund to the wallet locks them in.
    const { ownerOrgId, balanceAfter } = await walletCredit(tx, {
      billingAccountId,
      amountPaise: paise,
      reason: "REFUND",
      paymentId,
    });
    account = { kind: "WALLET", organizationId: ownerOrgId };
    await tx.orgAuditLog.create({
      data: {
        organizationId: ownerOrgId,
        actorOrgMembershipId: null,
        category: "WALLET",
        action: AUDIT_ACTIONS.WALLET.WALLET_REFUND,
        description: `${formatCurrencyAmount(paise, SETTLEMENT_CURRENCY)} returned to the organisation wallet: a session past the limit was never held`,
        details: {
          paymentId,
          overageEventId: charge.overageEventId,
          amountPaise: paise,
          balanceAfterPaise: balanceAfter,
        },
      },
    });
  }
  await tx.payment.update({
    where: { id: paymentId },
    data: {
      amountPaise: { decrement: paise },
      taxAmountPaise: { decrement: taxPaise },
    },
  });
  await tx.paymentLeg.update({
    where: { paymentId_source: { paymentId, source: leg } },
    data: { amountPaise: { decrement: paise } },
  });
  if (leg === "OVERAGE_INVOICE_ACCRUAL" && !charge.issuedInvoiceId) {
    await returnBaseToBookingLeg(tx, paymentId, basePaise);
  }
  if (!(await hasBookingJournal(tx, paymentId))) return;
  await postLedgerTxn(tx, {
    idempotencyKey: `${ORG_CHARGE_OFF_BOOKING_KEY_PREFIX}${charge.overageEventId}`,
    kind: "BOOKING",
    paymentId,
    description: "Session past the limit never held",
    postings: returnedTo(account, credited ?? takenOff),
  });
}

/** The session's own price goes back to the booking's leg, but for what the overage leg's reversal still needs. */
async function returnBaseToBookingLeg(
  tx: Tx,
  paymentId: string,
  basePaise: number,
): Promise<void> {
  const legs = await tx.paymentLeg.findMany({
    where: { paymentId },
    select: { source: true, amountPaise: true },
  });
  const on = (source: PaymentLegSource) =>
    legs.find((l) => l.source === source)?.amountPaise ?? 0;
  const movedPaise = Math.min(
    basePaise,
    on("OVERAGE_INVOICE_ACCRUAL") + on("OVERAGE_INVOICE_ACCRUAL_REVERSAL"),
  );
  if (movedPaise <= 0) return;
  for (const [source, amountPaise] of [
    ["OVERAGE_INVOICE_ACCRUAL", { decrement: movedPaise }],
    ["INVOICE_ACCRUAL", { increment: movedPaise }],
  ] as const) {
    await tx.paymentLeg.update({
      where: { paymentId_source: { paymentId, source } },
      data: { amountPaise },
    });
  }
}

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
