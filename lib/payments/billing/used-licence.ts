/**
 * The licence days used but not yet invoiced when a term runs out, is renewed,
 * or is replaced or ended partway through a period. The fee is billed after each
 * period, so without this they are never invoiced:
 * docs/enterprise/30-programs-and-lifecycle/07-contract-lifecycle.md.
 */
import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import { istDayOfMonth, istDayStart } from "@/lib/compliance/ist-period";
import { EMAIL_BUDGET_MS } from "@/lib/email/config";
import type { RunReport } from "@/lib/email/send-report";
import {
  attemptStaged,
  type StagedRecipientEmail,
} from "@/lib/email/send-to-recipients";
import {
  MONEY_EMAIL_TYPES,
  stageOrgBillingEmail,
} from "@/lib/email/senders/money";
import { AUDIT_ACTIONS } from "@/lib/enterprise/audit-actions";
import { nextPeriodEnd } from "@/lib/enterprise/cycle-engine";
import { BILLABLE_ORG_STATUSES } from "@/lib/enterprise/org-status";
import { recordSystemEventSafe } from "@/lib/enterprise/system-events";
import { attemptTrigger, type StagedTrigger } from "@/lib/novu";
import { notifyOrgInvoiceIssued } from "@/lib/novu/org-workflows";
import { supplierStateCode } from "@/lib/payments/billing/consumer-invoice";
import {
  INVOICE_PARTIES_ORG_SELECT,
  invoiceParties,
  orgInvoiceGst,
} from "@/lib/payments/billing/invoice-parties";
import {
  anyoneHeld,
  endedPlaceDays,
  licencePlaces,
  type LicencePlace,
} from "@/lib/payments/billing/licence-places";
import {
  licenceFeePaise,
  hasLicencePrice,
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
  /** People billed on a per-person licence, those whose place ended included; null on a flat fee. */
  people: number | null;
  subtotalPaise: number;
  taxPaise: number;
  totalPaise: number;
}

export interface LicenceSubscription extends LicenceTerms {
  id: string;
  billingAccountId: string;
}

interface Span {
  from: Date;
  to: Date;
}

interface UsedLicence {
  from: Date;
  to: Date;
  lines: LicenceLine[];
  subtotalPaise: number;
  /** The days in it, apart where an invoice already covers what lies between. */
  spans: Span[];
  /** Null on a flat fee. */
  people: number | null;
}

/** The days a contract invoice already covers; the end day is not one of them. */
export interface InvoicedDays {
  billingCycleStart: Date | null;
  billingCycleEnd: Date | null;
}

const indiaDays = (from: Date, to: Date) =>
  (istDayStart(to).getTime() - istDayStart(from).getTime()) / DAY_MS;
const lastDayBefore = (at: Date) =>
  new Date(istDayStart(at).getTime() - DAY_MS);

/** PURE. The parts of the India days from `first` up to `end` that no invoice covers. */
function uninvoicedSpans(first: Date, end: Date, invoiced: InvoicedDays[]) {
  const spans: Span[] = [];
  let from = istDayStart(first);
  const to = istDayStart(end);
  const covered = invoiced
    .flatMap(({ billingCycleStart, billingCycleEnd }) =>
      billingCycleStart && billingCycleEnd
        ? [
            {
              start: istDayStart(billingCycleStart),
              end: istDayStart(billingCycleEnd),
            },
          ]
        : [],
    )
    .sort((a, b) => a.start.getTime() - b.start.getTime());
  for (const range of covered) {
    if (range.start >= to) break;
    if (range.start > from) spans.push({ from, to: range.start });
    if (range.end > from) from = range.end;
  }
  if (from < to) spans.push({ from, to });
  return spans;
}

/** PURE. Where billing goes on from `at`: past the invoiced days that run on from it with no gap. */
function resumeFrom(at: Date, invoiced: InvoicedDays[]): Date {
  const ranges = invoiced
    .flatMap(({ billingCycleStart: start, billingCycleEnd: end }) =>
      start && end ? [{ start, end }] : [],
    )
    .sort((a, b) => a.start.getTime() - b.start.getTime());
  let resume = at;
  for (const { start, end } of ranges) {
    if (istDayStart(start) > istDayStart(resume)) break;
    if (istDayStart(end) > istDayStart(resume)) resume = end;
  }
  return resume;
}

const daysIn = (spans: Span[]) =>
  spans.reduce((sum, span) => sum + indiaDays(span.from, span.to), 0);

/** PURE. The lines of one period's `spans`: the fee, then the places that ended; `left` is who held those. */
function periodLines(
  sub: LicenceTerms,
  daysInPeriod: number,
  spans: Span[],
  places: LicencePlace[],
): { lines: LicenceLine[]; counted: boolean; left: string[] } {
  const lines: LicenceLine[] = [];
  // Someone who joins after a period nobody held a place in is not billed for it.
  const fee =
    sub.model === "FLAT_FEE" || anyoneHeld(places, spans)
      ? licenceFeePaise(sub)
      : 0;
  const days = daysIn(spans);
  const dates = spans
    .map(({ from, to }) => {
      const lastDay = formatInvoiceDate(lastDayBefore(to));
      return `${formatInvoiceDate(from)} to ${lastDay}`;
    })
    .join(", ");
  const whole = wholePeriodLine(sub);
  if (fee > 0 && days === daysInPeriod) {
    lines.push(whole);
  } else if (fee > 0 && days > 0) {
    lines.push({
      description: `${whole.description}, ${days} of ${daysInPeriod} days (${dates})`,
      quantity: 1,
      unitPricePaise: prorate(fee, days, daysInPeriod, "round"),
    });
  }
  const ended = endedPlaceDays(places, spans);
  if (ended.days > 0) {
    const n = ended.people.length;
    lines.push({
      description: `Per-seat license, ${n} ${n === 1 ? "seat" : "seats"} that ended, ${ended.days} seat-days of a ${daysInPeriod}-day period (${dates})`,
      quantity: 1,
      unitPricePaise: prorate(
        sub.ratePerSeatPaise ?? 0,
        ended.days,
        daysInPeriod,
        "round",
      ),
    });
  }
  return { lines, counted: fee > 0 && days > 0, left: ended.people };
}

/** PURE. Spans that touch, joined into one. */
function joined(spans: Span[]): Span[] {
  const out: Span[] = [];
  for (const span of spans) {
    const last = out.at(-1);
    if (last && indiaDays(last.to, span.from) === 0) last.to = span.to;
    else out.push({ ...span });
  }
  return out;
}

/**
 * PURE. The days of the running period and those after it that no invoice
 * covers, up to but not including the India day of `to`: that day is the new
 * terms' first, or the one the licence or its term ended on. Each period is its
 * fee times the days billed over the days in it, rounded half up to a paisa
 * once, before tax. A period no job reached in time is billed whole. On a
 * per-person licence a place that ended is billed for the days it was held, on a
 * line of its own.
 */
export function usedLicence(
  read: LicenceTerms,
  to: Date,
  invoiced: InvoicedDays[] = [],
  places: LicencePlace[] = [],
): UsedLicence | null {
  const lapsed = places.filter((place) => place.state === "lapsed").length;
  const sub = {
    ...read,
    activeSeatCount: Math.max(0, read.activeSeatCount - lapsed),
  };
  const lines: LicenceLine[] = [];
  const billed: Span[] = [];
  const left = new Set<string>();
  let people = 0;
  let start = sub.currentCycleStart;
  let end = sub.currentCycleEnd;
  while (indiaDays(start, to) > 0) {
    const spans = uninvoicedSpans(start, end < to ? end : to, invoiced);
    const period = periodLines(sub, indiaDays(start, end), spans, places);
    lines.push(...period.lines);
    if (period.counted) people = sub.activeSeatCount;
    for (const person of period.left) left.add(person);
    billed.push(...spans);
    start = end;
    end = nextPeriodEnd(end, sub.cycle, istDayOfMonth(sub.startsAt));
  }
  const first = billed[0];
  const last = billed.at(-1);
  if (!first || !last) return null;
  return {
    from:
      first.from > sub.currentCycleStart ? first.from : sub.currentCycleStart,
    to: indiaDays(last.to, to) > 0 ? last.to : to,
    lines,
    subtotalPaise: lines.reduce(
      (sum, line) => sum + line.quantity * line.unitPricePaise,
      0,
    ),
    spans: joined(billed),
    people: sub.model === "PER_SEAT" ? people + left.size : null,
  };
}

/**
 * The account's licence invoices that reach the running period or later, one
 * raised by hand included.
 */
export function licenceInvoices(
  db: PrismaLike,
  sub: LicenceSubscription,
  /** An invoice being checked, whose own days don't count. */
  exceptInvoiceId?: string,
): Promise<InvoicedDays[]> {
  return db.organizationInvoice.findMany({
    where: {
      ...(exceptInvoiceId && { id: { not: exceptInvoiceId } }),
      billingAccountId: sub.billingAccountId,
      contractId: { not: null },
      status: { notIn: ["VOID", "CANCELLED"] },
      billingCycleStart: { not: null },
      billingCycleEnd: { gte: sub.currentCycleStart },
    },
    select: { billingCycleStart: true, billingCycleEnd: true },
  });
}

/** What the days before `end` still cost, read as they stand; null when every day is invoiced. */
export async function readUsedLicence(
  db: PrismaLike,
  sub: LicenceSubscription,
  end: Date,
): Promise<UsedLicence | null> {
  return usedLicence(
    sub,
    end,
    await licenceInvoices(db, sub),
    await licencePlaces(db, sub, end),
  );
}

export interface UnbilledRange {
  from: Date;
  lastDay: Date;
  subtotalPaise: number;
}

/** Each run of days before `end` that is owed and on no invoice, priced alone, so an invoice can be raised for it. */
export async function readUnbilledRanges(
  db: PrismaLike,
  sub: LicenceSubscription,
  end: Date,
  exceptInvoiceId?: string,
): Promise<UnbilledRange[]> {
  const places = await licencePlaces(db, sub, end);
  const invoiced = await licenceInvoices(db, sub, exceptInvoiceId);
  const used = usedLicence(sub, end, invoiced, places);
  const ranges = (used?.spans ?? []).map((span) => ({
    from: span.from,
    lastDay: lastDayBefore(span.to),
    subtotalPaise: priceAlone(sub, span, places),
  }));
  return ranges.filter((range) => range.subtotalPaise > 0);
}

/** PURE. What the days of `span` cost by themselves, as if those before it were on an invoice. */
const priceAlone = (
  sub: LicenceSubscription,
  { from, to }: Span,
  places: LicencePlace[],
): number =>
  usedLicence(
    sub,
    to,
    [{ billingCycleStart: sub.currentCycleStart, billingCycleEnd: from }],
    places,
  )?.subtotalPaise ?? 0;

/**
 * PURE. The licence with its clock on the period that holds `day`, for days the
 * clock has passed; null for a day before it, or off its run of periods.
 */
function clockAt(
  sub: LicenceSubscription,
  day: Date,
): LicenceSubscription | null {
  if (indiaDays(sub.currentCycleStart, day) >= 0) return sub;
  if (indiaDays(sub.startsAt, day) < 0) return null;
  let found: LicenceSubscription | null = null;
  let start = sub.startsAt;
  while (indiaDays(start, sub.currentCycleStart) > 0) {
    const end = nextPeriodEnd(start, sub.cycle, istDayOfMonth(sub.startsAt));
    if (!found && indiaDays(day, end) > 0) {
      found = { ...sub, currentCycleStart: start, currentCycleEnd: end };
    }
    start = end;
  }
  return indiaDays(start, sub.currentCycleStart) === 0 ? found : null;
}

/**
 * What the days from `from` up to `to` cost by themselves; 0 unless all of them
 * were used before `until`. It reads no other invoice: `createOrgInvoice` refuses
 * days another one covers, and the licence jobs leave out days one already has.
 */
export async function licenceDaysPaise(
  db: PrismaLike,
  sub: LicenceSubscription,
  { from, to, until }: { from: Date; to: Date; until: Date },
): Promise<number> {
  const span = { from: istDayStart(from), to: istDayStart(to) };
  const at = clockAt(sub, span.from);
  if (!at || span.to <= span.from || span.to > istDayStart(until)) return 0;
  return priceAlone(at, span, await licencePlaces(db, at, until));
}

/** The days before `end` that no invoice covers; null when there are none. */
export async function openLicenceDays(
  db: PrismaLike,
  sub: LicenceSubscription,
  end: Date,
): Promise<{ from: Date; lastDay: Date } | null> {
  const used = await readUsedLicence(db, sub, end);
  return used && { from: used.from, lastDay: lastDayBefore(used.to) };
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
  const used = await readUsedLicence(db, sub, args.until);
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
    people: used.people,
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
  /** When the next period may start: past the invoiced days that run on from the change. */
  nextStart: Date;
  /** False when the days stay open for later and the clock was left as it was. */
  moved: boolean;
  invoice: MintedLicenceInvoice | null;
  bells: StagedTrigger[];
  emails: StagedRecipientEmail[];
}

/**
 * Invoices the used days and moves the licence clock past them, in the caller's
 * transaction. The row is claimed by compare-and-set on the terms as read, as
 * the licence job claims a period, so of two changes, or a change and a job, one
 * bills a day; the invoices and the places are read under that claim. Call it before touching
 * the contract: the job locks the subscription first too. Refuses an amount
 * other than `expectedTotalPaise`.
 */
export async function settleUsedLicence(
  tx: Tx,
  args: {
    organizationId: string;
    /** Null when a job acts for the platform. */
    actorOrgMembershipId: string | null;
    sub: LicenceSubscription;
    paymentTermsDays: number;
    until: Date;
    /** When the new terms start, or the instant the contract ends. */
    nextStart: Date;
    ends: boolean;
    /** The figure the person agreed; null for a job, which has nobody to ask. */
    expectedTotalPaise: number | undefined | null;
  },
): Promise<SettledLicence> {
  const { organizationId, sub, until } = args;
  const asRead = { id: sub.id, ...licenceTermsAsRead(sub) };
  const claimed = await tx.billingSubscription.updateMany({
    where: asRead,
    data: { updatedAt: new Date() },
  });
  if (claimed.count === 0) throw licenceBillChanged();

  const invoiced = await licenceInvoices(tx, sub);
  const used = usedLicence(
    sub,
    until,
    invoiced,
    await licencePlaces(tx, sub, until),
  );
  const owes = used !== null && used.subtotalPaise > 0;
  // Days nobody held a place on a per-person licence cost nothing, and pass.
  const passes = !owes && hasLicencePrice(sub) && sub.model === "PER_SEAT";
  const registered = isPlatformGstRegistered();
  const expected = args.expectedTotalPaise ?? 0;
  const nextStart = args.ends
    ? args.nextStart
    : resumeFrom(args.nextStart, invoiced);
  const settled: SettledLicence = {
    nextStart,
    moved: false,
    invoice: null,
    bells: [],
    emails: [],
  };

  if (used && args.ends && !passes && !(owes && registered)) {
    // Days no fee can be put on stay open on the ended contract.
    if (expected !== 0) throw licenceBillChanged(null);
    return settled;
  }
  if (owes && !registered) {
    // A job carries the period on instead, to be billed once it can be.
    if (args.expectedTotalPaise === null) return settled;
    throw new OpsRefusal(
      GST_REGISTRATION_REQUIRED,
      GST_INVOICE_REGISTRATION_MESSAGE,
      403,
    );
  }

  const nextEnd = nextPeriodEnd(
    nextStart,
    sub.cycle,
    istDayOfMonth(sub.startsAt),
  );
  await tx.billingSubscription.updateMany({
    where: asRead,
    data: {
      currentCycleStart: nextStart,
      currentCycleEnd: nextEnd,
      nextInvoiceAt: nextEnd,
    },
  });
  settled.moved = true;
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
  if (args.expectedTotalPaise !== null && invoice.totalPaise !== expected) {
    throw licenceBillChanged({
      from: used.from.toISOString(),
      lastDay: lastDayBefore(used.to).toISOString(),
      people: used.people,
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

/**
 * Invoices what is left of a term that is over, on its own contract and in the
 * caller's transaction: for the jobs that end or renew a term, and the licence
 * job. `ends` is false when a renewal carries the licence on. Null, with the
 * days left open, for an organisation that is not billed.
 */
export async function settleEndedTerm(
  tx: Tx,
  args: {
    organizationId: string;
    sub: LicenceSubscription;
    paymentTermsDays: number;
    end: Date;
    ends: boolean;
  },
): Promise<SettledLicence | null> {
  // Read here, not where the job chose its work: a suspension since then holds.
  const org = await tx.organization.findUnique({
    where: { id: args.organizationId },
    select: { status: true },
  });
  if (!org || !BILLABLE_ORG_STATUSES.includes(org.status)) return null;
  const { end, ...rest } = args;
  return settleUsedLicence(tx, {
    ...rest,
    actorOrgMembershipId: null,
    until: end,
    nextStart: end,
    expectedTotalPaise: null,
  });
}

/**
 * After commit, for a job: sends the staged notices and reports a held draft.
 * What fails goes into `report`, which the job sends once for the whole run.
 */
export async function announceSettledLicence(
  organizationId: string,
  settled: SettledLicence | null,
  report: RunReport,
): Promise<void> {
  if (!settled) return;
  const failed = () =>
    report.add({
      message: `licence invoice notice failed for organisation ${organizationId}`,
      fingerprint: ["licence-invoice", "notify"],
      emailType: MONEY_EMAIL_TYPES.ORG_BILLING_RECEIPT,
      rank: 7,
    });
  try {
    for (const bell of settled.bells) {
      // The drain retries the rest and reports them; a dead letter ends here.
      const sent = await attemptTrigger(bell, { suppressSentry: true });
      if (!sent.success && sent.outcome === "DEAD_LETTER") failed();
    }
    if (settled.emails.length > 0) {
      await attemptStaged(
        settled.emails,
        MONEY_EMAIL_TYPES.ORG_BILLING_RECEIPT,
        EMAIL_BUDGET_MS.JOB,
        report,
      );
    }
    await reportHeldLicenceInvoice(organizationId, settled.invoice);
  } catch (err) {
    // The notices are staged and the invoice committed; a relay sends them.
    console.error(
      `[licence-invoice] notify failed for organisation ${organizationId}:`,
      err,
    );
    failed();
  }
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
