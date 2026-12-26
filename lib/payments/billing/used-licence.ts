/**
 * The licence days used before a contract is replaced or ended partway through a
 * period. The fee is billed after each period, so without this they are never
 * invoiced: docs/enterprise/30-programs-and-lifecycle/07-contract-lifecycle.md.
 */
import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import {
  istCalendarDay,
  istDayOfMonth,
  istDayStart,
} from "@/lib/compliance/ist-period";
import type { StagedRecipientEmail } from "@/lib/email/send-to-recipients";
import { stageOrgBillingEmail } from "@/lib/email/senders/money";
import { AUDIT_ACTIONS } from "@/lib/enterprise/audit-actions";
import { nextPeriodEnd } from "@/lib/enterprise/cycle-engine";
import { recordSystemEventSafe } from "@/lib/enterprise/system-events";
import type { StagedTrigger } from "@/lib/novu";
import { notifyOrgInvoiceIssued } from "@/lib/novu/org-workflows";
import { supplierStateCode } from "@/lib/payments/billing/consumer-invoice";
import {
  INVOICE_PARTIES_ORG_SELECT,
  invoiceParties,
  orgInvoiceGst,
} from "@/lib/payments/billing/invoice-parties";
import {
  licenceFeePaise,
  licenceTermsAsRead,
  mintLicenceInvoice,
  wholePeriodLine,
  type LicenceLine,
  type LicenceTerms,
  type MintedLicenceInvoice,
} from "@/lib/payments/billing/licence-invoice";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";
import {
  GST_INVOICE_REGISTRATION_MESSAGE,
  GST_REGISTRATION_REQUIRED,
} from "@/lib/payments/tax/gst-regime";
import { prorate } from "@/lib/payments/utils/money";
import {
  getPlatformSupplier,
  isPlatformGstRegistered,
} from "@/lib/pdf/supplier";
import type { PrismaLike, Tx } from "@/lib/prisma";
import { formatInvoiceDate } from "@/lib/time/invoice-date";
import { getAppUrl } from "@/lib/url";

const DAY_MS = 24 * 60 * 60 * 1000;

/** What the person is shown before they confirm; `lastDay` is included. */
export interface LicenceBill {
  from: string;
  lastDay: string;
  /** People counted on a per-person licence; null on a flat fee. */
  people: number | null;
  subtotalPaise: number;
  taxPaise: number;
  totalPaise: number;
}

export interface LicenceSubscription extends LicenceTerms {
  id: string;
  billingAccountId: string;
}

interface UsedLicence {
  from: Date;
  to: Date;
  lines: LicenceLine[];
  subtotalPaise: number;
}

const indiaDay = (at: Date) => istCalendarDay(at).getTime() / DAY_MS;
const lastDayBefore = (at: Date) =>
  new Date(istDayStart(at).getTime() - DAY_MS);

/**
 * PURE. The days from `invoicedTo`, or the start of the running period, up to
 * but not including the India day of `to`: that day is the new terms' first, or
 * the one the licence ended on. Each period is its fee times the days used over
 * the days in it, rounded half up to a paisa once, before tax. A period the
 * renewal job has not reached yet is billed whole.
 */
export function usedLicence(
  sub: LicenceTerms,
  to: Date,
  invoicedTo: Date | null = null,
): UsedLicence | null {
  const from =
    invoicedTo && invoicedTo > sub.currentCycleStart
      ? invoicedTo
      : sub.currentCycleStart;
  if (indiaDay(from) >= indiaDay(to)) return null;

  const fee = licenceFeePaise(sub);
  const lines: LicenceLine[] = [];
  let start = sub.currentCycleStart;
  let end = sub.currentCycleEnd;
  while (indiaDay(start) < indiaDay(to)) {
    const first = Math.max(indiaDay(start), indiaDay(from));
    const days = Math.min(indiaDay(end), indiaDay(to)) - first;
    const daysInPeriod = indiaDay(end) - indiaDay(start);
    if (days === daysInPeriod) {
      lines.push(wholePeriodLine(sub));
    } else if (days > 0) {
      const lineFrom = start > from ? start : from;
      const lineTo = lastDayBefore(end < to ? end : to);
      lines.push({
        description: `${wholePeriodLine(sub).description}, ${days} of ${daysInPeriod} days (${formatInvoiceDate(lineFrom)} to ${formatInvoiceDate(lineTo)})`,
        quantity: 1,
        unitPricePaise: prorate(fee, days, daysInPeriod, "round"),
      });
    }
    start = end;
    end = nextPeriodEnd(end, sub.cycle, istDayOfMonth(sub.startsAt));
  }
  return {
    from,
    to,
    lines,
    subtotalPaise: lines.reduce(
      (sum, line) => sum + line.quantity * line.unitPricePaise,
      0,
    ),
  };
}

/** The end of the last day already on a contract's invoice, one raised by hand in advance included. */
async function licenceInvoicedTo(
  db: PrismaLike,
  sub: LicenceSubscription,
): Promise<Date | null> {
  const last = await db.organizationInvoice.findFirst({
    where: {
      billingAccountId: sub.billingAccountId,
      contractId: { not: null },
      status: { notIn: ["VOID", "CANCELLED"] },
      billingCycleStart: { not: null },
      billingCycleEnd: { not: null },
    },
    orderBy: { billingCycleEnd: "desc" },
    select: { billingCycleEnd: true },
  });
  return last?.billingCycleEnd ?? null;
}

/** An ended term is used up to its end, however late it is replaced or closed. */
export const licenceUsedUntil = (at: Date, effectiveTo: Date | null) =>
  effectiveTo && effectiveTo < at ? effectiveTo : at;

const orgSelect = {
  id: true,
  slug: true,
  invoiceNumberPrefix: true,
  requiresPO: true,
  dataResidencyRegion: true,
  ...INVOICE_PARTIES_ORG_SELECT,
} as const;

/** What replacing or ending the contract would invoice; null when no day is used or no invoice can be issued yet. */
export async function quoteUsedLicence(
  db: PrismaLike,
  args: { organizationId: string; sub: LicenceSubscription; until: Date },
): Promise<LicenceBill | null> {
  if (!isPlatformGstRegistered()) return null;
  const { sub } = args;
  const used = usedLicence(sub, args.until, await licenceInvoicedTo(db, sub));
  if (!used) return null;
  const org = await db.organization.findUniqueOrThrow({
    where: { id: args.organizationId },
    select: orgSelect,
  });
  const gst = orgInvoiceGst({
    subtotalPaise: used.subtotalPaise,
    parties: invoiceParties(org, getPlatformSupplier()),
    org,
    supplierStateCode: supplierStateCode(),
    now: new Date(),
  });
  return {
    from: used.from.toISOString(),
    lastDay: lastDayBefore(used.to).toISOString(),
    people: sub.model === "PER_SEAT" ? sub.activeSeatCount : null,
    subtotalPaise: gst.subtotalPaise,
    taxPaise: gst.totalPaise - gst.subtotalPaise,
    totalPaise: gst.totalPaise,
  };
}

export const licenceBillChanged = (licenceBill?: LicenceBill | null) =>
  new OpsRefusal(
    "LICENCE_BILL_CHANGED",
    "The amount for the days already used has just changed. Check the new amount, then confirm again.",
    409,
    licenceBill === undefined ? undefined : { licenceBill },
  );

export interface SettledLicence {
  /** When the next period may start: never before a day already invoiced. */
  nextStart: Date;
  invoice: MintedLicenceInvoice | null;
  bells: StagedTrigger[];
  emails: StagedRecipientEmail[];
}

/**
 * Invoices the used days and moves the licence clock past them, in the caller's
 * transaction. The clock moves by compare-and-set on the terms as read, as the
 * renewal job's claim does, so of two changes, or a change and the job, one
 * bills a day. Call it before touching the contract: the job locks the
 * subscription first too. Refuses an amount other than `expectedTotalPaise`.
 */
export async function settleUsedLicence(
  tx: Tx,
  args: {
    organizationId: string;
    actorOrgMembershipId: string;
    sub: LicenceSubscription;
    paymentTermsDays: number;
    until: Date;
    /** When the new terms start, or the instant the contract ends. */
    nextStart: Date;
    ends: boolean;
    expectedTotalPaise: number | undefined;
  },
): Promise<SettledLicence> {
  const { organizationId, sub, until } = args;
  const invoicedTo = await licenceInvoicedTo(tx, sub);
  const used = usedLicence(sub, until, invoicedTo);
  const owes = used !== null && used.subtotalPaise > 0;
  const registered = isPlatformGstRegistered();
  const expected = args.expectedTotalPaise ?? 0;
  const nextStart =
    !args.ends && invoicedTo && invoicedTo > args.nextStart
      ? invoicedTo
      : args.nextStart;
  const settled: SettledLicence = {
    nextStart,
    invoice: null,
    bells: [],
    emails: [],
  };

  if (used && args.ends && !(owes && registered)) {
    // Days no fee can be put on stay open on the ended contract for a person to invoice.
    if (expected !== 0) throw licenceBillChanged(null);
    return settled;
  }
  if (owes && !registered) {
    throw new OpsRefusal(
      GST_REGISTRATION_REQUIRED,
      GST_INVOICE_REGISTRATION_MESSAGE,
      403,
    );
  }

  const nextEnd = nextPeriodEnd(
    nextStart,
    sub.cycle,
    // A start moved past days already invoiced is still the old run of periods.
    nextStart > args.nextStart ? istDayOfMonth(sub.startsAt) : undefined,
  );
  const claimed = await tx.billingSubscription.updateMany({
    where: { id: sub.id, ...licenceTermsAsRead(sub) },
    data: {
      currentCycleStart: nextStart,
      currentCycleEnd: nextEnd,
      nextInvoiceAt: nextEnd,
    },
  });
  if (claimed.count === 0) throw licenceBillChanged();
  if (!used || !owes) {
    if (expected !== 0) throw licenceBillChanged(null);
    return settled;
  }

  const org = await tx.organization.findUniqueOrThrow({
    where: { id: organizationId },
    select: orgSelect,
  });
  const invoice = await mintLicenceInvoice(tx, {
    org,
    billingAccountId: sub.billingAccountId,
    contractId: sub.contractId,
    paymentTermsDays: args.paymentTermsDays,
    lines: used.lines,
    cycleStart: used.from,
    cycleEnd: used.to,
    supplierStateCode: supplierStateCode(),
  });
  if (invoice.totalPaise !== expected) {
    throw licenceBillChanged({
      from: used.from.toISOString(),
      lastDay: lastDayBefore(used.to).toISOString(),
      people: sub.model === "PER_SEAT" ? sub.activeSeatCount : null,
      subtotalPaise: used.subtotalPaise,
      taxPaise: invoice.totalPaise - used.subtotalPaise,
      totalPaise: invoice.totalPaise,
    });
  }
  await tx.orgAuditLog.create({
    data: {
      organizationId,
      actorOrgMembershipId: args.actorOrgMembershipId,
      category: "INVOICE",
      action: AUDIT_ACTIONS.INVOICE.INVOICE_GENERATED,
      description: `${invoice.heldFor ? "Drafted" : "Issued"} invoice ${invoice.invoiceNumber} for the licence days used`,
      details: {
        invoiceId: invoice.invoiceId,
        invoiceNumber: invoice.invoiceNumber,
        totalPaise: invoice.totalPaise,
        status: invoice.heldFor ? "DRAFT" : "ISSUED",
        contractId: sub.contractId,
      },
    },
  });
  return {
    ...settled,
    invoice,
    ...(!invoice.heldFor && (await stageNotices(tx, org, invoice))),
  };
}

/** The owners' invoice bell and email, staged with the invoice so a crash after commit loses neither. */
async function stageNotices(
  tx: Tx,
  org: { id: string; name: string },
  invoice: MintedLicenceInvoice,
): Promise<Pick<SettledLicence, "bells" | "emails">> {
  const origin = getAppUrl();
  const dashboardUrl = `${origin}/dashboard/organization/${org.id}/billing/invoices/${invoice.invoiceId}`;
  const owners = await tx.orgMembership.findMany({
    where: { organizationId: org.id, status: "ACTIVE", role: "OWNER" },
    select: { userId: true },
  });
  const bells =
    (await notifyOrgInvoiceIssued(
      org.id,
      {
        invoiceNumber: invoice.invoiceNumber,
        orgName: org.name,
        totalPaise: invoice.totalPaise,
        currency: SETTLEMENT_CURRENCY,
        dueDate: invoice.dueDate.toISOString(),
        dashboardUrl,
        pdfUrl: `${origin}/api/organizations/${org.id}/billing-account/invoices/${invoice.invoiceId}/pdf`,
      },
      { tx, entityRef: `orgInvoice:${invoice.invoiceId}` },
    )) ?? [];
  const emails =
    (await stageOrgBillingEmail(tx, {
      recipientUserIds: owners.map((row) => row.userId),
      organizationId: org.id,
      orgName: org.name,
      kind: "INVOICE_ISSUED",
      amountPaise: invoice.totalPaise,
      currency: SETTLEMENT_CURRENCY,
      invoiceId: invoice.invoiceId,
      invoiceNumber: invoice.invoiceNumber,
      dueDate: invoice.dueDate,
      dashboardUrl,
    })) ?? [];
  return { bells, emails };
}

/** After commit: tells operations about a draft only the platform can issue, as the renewal job does. */
export async function reportHeldLicenceInvoice(
  organizationId: string,
  invoice: MintedLicenceInvoice | null,
): Promise<void> {
  if (!invoice?.heldFor) return;
  await recordSystemEventSafe({
    organizationId,
    category: "INVOICE",
    severity: "WARN",
    message:
      invoice.heldFor === "po"
        ? "SUBSCRIPTION_PO_NOT_COVERED: 1 subscription invoice(s) held as DRAFT because no active purchase order covers them"
        : "SUBSCRIPTION_ADDRESS_MISSING: 1 subscription invoice(s) held as DRAFT because the organisation has no complete registered address",
    context: {
      invoices: [{ organizationId, invoiceNumber: invoice.invoiceNumber }],
    },
  });
}
