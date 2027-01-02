import { NextRequest, NextResponse } from "next/server";
import type { Prisma } from "@prisma/client";

import prisma from "@/lib/prisma";
import type { Session } from "@/lib/auth";
import { requireBackofficeSurface } from "@/lib/auth-helpers";
import {
  CSV_EXPORT_ROW_CAP,
  csvExportResponse,
  csvOperatorTime,
  csvRupees,
  type CsvColumn,
} from "@/lib/backoffice/csv-export";
import {
  consumerInvoiceQuerySchema,
  consumerInvoiceWhere,
  invoiceScopeSchema,
  orgInvoiceQuerySchema,
  orgInvoiceWhere,
  type InvoiceScope,
} from "@/lib/backoffice/invoice-list-filters";
import type {
  ConsumerInvoiceListItem,
  OrgInvoiceListItem,
} from "@/lib/backoffice/invoice-list-schemas";
import { readPageParams, type PageParams } from "@/lib/backoffice/list-paging";
import { refuseListExport } from "@/lib/backoffice/list-export-gate";
import { opsActorOf, recordCsvExport } from "@/lib/backoffice/ops-action-log";
import { OVERDUE_ORG_INVOICE_WHERE } from "@/lib/backoffice/queue-predicates";
import { removedParamResponse } from "@/lib/backoffice/removed-param";
import { BOOKING_TITLE_SELECT, bookingRefOf } from "@/lib/data/booking-title";
import {
  consumerInvoiceStatus,
  orgInvoiceBadge,
} from "@/lib/labels/backoffice-labels";
import { reportSentryError } from "@/lib/observability/report";
import {
  readCreditedSettlements,
  readCreditUses,
  type CreditOfInvoice,
  outstandingPaiseByInvoice,
} from "@/lib/payments/billing/invoice-balance";
import {
  SETTLEMENT_CURRENCY,
  withAmountCurrency,
} from "@/lib/payments/settlement-currency";
import { httpsHref } from "@/schemas/url";
import { invoiceNumberText } from "@/lib/payments/billing/draft-number";

/** Allowlist: the supplier and buyer address snapshots stay on the server. */
const CONSUMER_INVOICE_SELECT = {
  id: true,
  paymentId: true,
  userId: true,
  invoiceNumber: true,
  buyerName: true,
  buyerEmail: true,
  taxableValuePaise: true,
  cgstPaise: true,
  sgstPaise: true,
  igstPaise: true,
  totalPaise: true,
  issuedAt: true,
  creditNotes: {
    select: { creditNoteNumber: true, isCommercial: true },
    orderBy: [{ issuedAt: "asc" }, { id: "asc" }],
  },
  // The booking the invoice bills, named in the same read.
  payment: { select: { appointment: { select: BOOKING_TITLE_SELECT } } },
} satisfies Prisma.ConsumerInvoiceSelect;

/** The one joined read behind a list page and its CSV export, newest first. */
const readConsumerInvoices = (
  where: Prisma.ConsumerInvoiceWhereInput,
  range: { skip?: number; take: number },
) =>
  prisma.consumerInvoice.findMany({
    relationLoadStrategy: "join",
    where,
    ...range,
    orderBy: [{ issuedAt: "desc" }, { id: "desc" }],
    select: CONSUMER_INVOICE_SELECT,
  });

type ConsumerInvoiceRow = Awaited<
  ReturnType<typeof readConsumerInvoices>
>[number];

/** Allowlist: the e-invoice payload and the line items stay on the server. */
const ORG_INVOICE_SELECT = {
  id: true,
  invoiceNumber: true,
  status: true,
  issuedAt: true,
  createdAt: true,
  dueDate: true,
  paidAt: true,
  buyerGstin: true,
  subtotalPaise: true,
  cgstPaise: true,
  sgstPaise: true,
  igstPaise: true,
  totalPaise: true,
  pdfUrl: true,
  organization: { select: { id: true, name: true } },
} satisfies Prisma.OrganizationInvoiceSelect;

const readOrgInvoices = (
  where: Prisma.OrganizationInvoiceWhereInput,
  range: { skip?: number; take: number },
) =>
  prisma.organizationInvoice.findMany({
    where,
    ...range,
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: ORG_INVOICE_SELECT,
  });

type OrgInvoiceRow = Awaited<ReturnType<typeof readOrgInvoices>>[number];

/** Paise arrive as numbers; the payload type still says bigint. */
function toConsumerInvoiceItem(
  inv: ConsumerInvoiceRow,
  showEmail: boolean,
): ConsumerInvoiceListItem {
  return {
    id: inv.id,
    paymentId: inv.paymentId,
    invoiceNumber: inv.invoiceNumber,
    issuedAt: inv.issuedAt.toISOString(),
    buyer: {
      id: inv.userId,
      name: inv.buyerName,
      email: showEmail ? inv.buyerEmail : null,
    },
    taxableValuePaise: Number(inv.taxableValuePaise),
    cgstPaise: Number(inv.cgstPaise),
    sgstPaise: Number(inv.sgstPaise),
    igstPaise: Number(inv.igstPaise),
    totalPaise: Number(inv.totalPaise),
    currency: SETTLEMENT_CURRENCY,
    status: inv.creditNotes.length > 0 ? "CREDIT_NOTED" : "ISSUED",
    creditNotes: inv.creditNotes.map((note) => ({
      number: note.creditNoteNumber,
      commercial: note.isCommercial,
    })),
    booking: bookingRefOf(inv.payment.appointment),
    pdfUrl: `/api/payments/${inv.paymentId}/invoice/pdf`,
  };
}

/** A stored https link, else the document route for an invoice that is no longer a draft. */
function orgInvoicePdfUrl(inv: OrgInvoiceRow): string | null {
  const stored = httpsHref(inv.pdfUrl);
  if (stored) return stored;
  if (inv.status === "DRAFT") return null;
  return `/api/organizations/${inv.organization.id}/billing-account/invoices/${inv.id}/pdf`;
}

function toOrgInvoiceItem(
  inv: OrgInvoiceRow,
  outstandingPaise: number,
  credit: Pick<CreditOfInvoice, "taken" | "sent">,
  settledByCreditNote: boolean,
): OrgInvoiceListItem {
  return {
    id: inv.id,
    invoiceNumber: invoiceNumberText(inv.invoiceNumber),
    status: inv.status,
    issuedAt: inv.issuedAt?.toISOString() ?? null,
    createdAt: inv.createdAt.toISOString(),
    dueDate: inv.dueDate.toISOString(),
    paidAt: inv.paidAt?.toISOString() ?? null,
    organization: inv.organization,
    gstin: inv.buyerGstin,
    taxableValuePaise: Number(inv.subtotalPaise),
    cgstPaise: Number(inv.cgstPaise),
    sgstPaise: Number(inv.sgstPaise),
    igstPaise: Number(inv.igstPaise),
    totalPaise: Number(inv.totalPaise),
    outstandingPaise,
    settledByCreditNote,
    creditTaken: credit.taken,
    creditSent: credit.sent,
    currency: SETTLEMENT_CURRENCY,
    pdfUrl: orgInvoicePdfUrl(inv),
  };
}

/** The rows as list items with what each still owes and the credit it used, from one read of each for all of them. */
async function toOrgInvoiceItems(
  rows: OrgInvoiceRow[],
): Promise<OrgInvoiceListItem[]> {
  const outstanding = await outstandingPaiseByInvoice(prisma, rows);
  const creditOf = await readCreditUses(
    prisma,
    rows.map((inv) => inv.id),
  );
  const credited = await readCreditedSettlements(
    prisma,
    rows.map((inv) => inv.id),
  );
  return rows.map((inv) =>
    toOrgInvoiceItem(
      inv,
      outstanding.get(inv.id) ?? 0,
      creditOf(inv.id),
      credited.get(inv.id)?.byCreditNote ?? false,
    ),
  );
}

type StatedAmounts = Pick<
  ConsumerInvoiceListItem,
  "taxableValuePaise" | "cgstPaise" | "sgstPaise" | "igstPaise" | "totalPaise"
>;

/** The amounts every invoice states, as the table shows them. */
const amountColumns = <Row extends StatedAmounts>(): CsvColumn<Row>[] => [
  { header: "Taxable value", cell: (inv) => csvRupees(inv.taxableValuePaise) },
  { header: "CGST", cell: (inv) => csvRupees(inv.cgstPaise) },
  { header: "SGST", cell: (inv) => csvRupees(inv.sgstPaise) },
  { header: "IGST", cell: (inv) => csvRupees(inv.igstPaise) },
  { header: "Total", cell: (inv) => csvRupees(inv.totalPaise) },
];

const currencyColumn = <
  Row extends { currency: string },
>(): CsvColumn<Row> => ({
  header: "Currency",
  cell: (inv) => inv.currency,
});

/** Every column reads the list item, so a file holds nothing the list does not send. */
const CONSUMER_INVOICE_CSV_COLUMNS: CsvColumn<ConsumerInvoiceListItem>[] = [
  { header: "Invoice number", cell: (inv) => inv.invoiceNumber },
  { header: "Issued (IST)", cell: (inv) => csvOperatorTime(inv.issuedAt) },
  { header: "Buyer name", cell: (inv) => inv.buyer.name },
  { header: "Buyer email", cell: (inv) => inv.buyer.email },
  ...amountColumns<ConsumerInvoiceListItem>(),
  currencyColumn<ConsumerInvoiceListItem>(),
  { header: "Status", cell: (inv) => consumerInvoiceStatus(inv.status).label },
  {
    header: "Credit notes",
    cell: (inv) => inv.creditNotes.map((note) => note.number).join("; "),
  },
];

const ORG_INVOICE_CSV_COLUMNS: CsvColumn<OrgInvoiceListItem>[] = [
  { header: "Invoice number", cell: (inv) => inv.invoiceNumber },
  { header: "Issued (IST)", cell: (inv) => csvOperatorTime(inv.issuedAt) },
  { header: "Organisation", cell: (inv) => inv.organization.name },
  { header: "GSTIN", cell: (inv) => inv.gstin },
  ...amountColumns<OrgInvoiceListItem>(),
  {
    header: "Credit from earlier invoices",
    cell: (inv) =>
      csvRupees(inv.creditTaken.reduce((sum, use) => sum + use.amountPaise, 0)),
  },
  // What the invoice still owes, beside the total it was raised for; a draft asks for nothing yet.
  {
    header: "Outstanding",
    cell: (inv) => csvRupees(inv.status === "DRAFT" ? 0 : inv.outstandingPaise),
  },
  currencyColumn<OrgInvoiceListItem>(),
  { header: "Status", cell: (inv) => orgInvoiceBadge(inv).label },
  { header: "Due (IST)", cell: (inv) => csvOperatorTime(inv.dueDate) },
  // For one settled by credit note it is the day of the last note.
  { header: "Paid (IST)", cell: (inv) => csvOperatorTime(inv.paidAt) },
];

const invalidQuery = () =>
  NextResponse.json(
    { error: "Invalid query parameters", code: "INVALID_QUERY" },
    { status: 400 },
  );

const rawQuery = (sp: URLSearchParams) => ({
  status: sp.get("status") ?? undefined,
  q: sp.get("q") || undefined,
  month: sp.get("month") || undefined,
  format: sp.get("format") || undefined,
});

const pageBody = <Item>(invoices: Item[], total: number, page: PageParams) => ({
  invoices,
  total,
  page: page.page,
  limit: page.limit,
  totalPages: Math.ceil(total / page.limit),
});

/** The audit row of an invoice export: which list, and its filters without the search text. */
const recordInvoiceExport = (
  session: Session,
  scope: InvoiceScope,
  query: { status?: string; month?: string; q?: string },
  rowsRead: number,
) =>
  recordCsvExport({
    actor: opsActorOf(session),
    surface: "invoices.read",
    list: "invoices",
    filters: {
      scope,
      status: query.status ?? null,
      month: query.month ?? null,
      searchApplied: Boolean(query.q),
    },
    rowsRead,
  });

async function consumerInvoices(
  sp: URLSearchParams,
  showEmail: boolean,
  session: Session,
) {
  const query = consumerInvoiceQuerySchema.safeParse(rawQuery(sp));
  if (!query.success) return invalidQuery();
  const where = consumerInvoiceWhere(query.data);

  // The list's own filter and order with no paging; one row past the cap shows the export is incomplete.
  if (query.data.format === "csv") {
    const refused = refuseListExport(session);
    if (refused) return refused;
    const rows = await readConsumerInvoices(where, {
      take: CSV_EXPORT_ROW_CAP + 1,
    });
    await recordInvoiceExport(session, "b2c", query.data, rows.length);
    return csvExportResponse(
      "invoices-b2c",
      rows.map((inv) => toConsumerInvoiceItem(inv, showEmail)),
      CONSUMER_INVOICE_CSV_COLUMNS,
    );
  }

  const page = readPageParams(sp);
  const [rows, total] = await Promise.all([
    readConsumerInvoices(where, { skip: page.skip, take: page.limit }),
    prisma.consumerInvoice.count({ where }),
  ]);
  return NextResponse.json(
    pageBody(
      rows.map((inv) => toConsumerInvoiceItem(inv, showEmail)),
      total,
      page,
    ),
  );
}

async function orgInvoices(sp: URLSearchParams, session: Session) {
  const query = orgInvoiceQuerySchema.safeParse(rawQuery(sp));
  if (!query.success) return invalidQuery();
  const where = orgInvoiceWhere(query.data);

  if (query.data.format === "csv") {
    const refused = refuseListExport(session);
    if (refused) return refused;
    const rows = await readOrgInvoices(where, { take: CSV_EXPORT_ROW_CAP + 1 });
    // Every read is done before the audit row, so a recorded export always sends its file.
    const items = await toOrgInvoiceItems(rows);
    await recordInvoiceExport(session, "b2b", query.data, rows.length);
    return csvExportResponse("invoices-b2b", items, ORG_INVOICE_CSV_COLUMNS);
  }

  const page = readPageParams(sp);
  const [rows, total, overdueCount] = await Promise.all([
    readOrgInvoices(where, { skip: page.skip, take: page.limit }),
    prisma.organizationInvoice.count({ where }),
    // Counted across every month and search, by the predicate the overdue filter lists.
    prisma.organizationInvoice.count({ where: OVERDUE_ORG_INVOICE_WHERE }),
  ]);
  return NextResponse.json(
    withAmountCurrency({
      ...pageBody(await toOrgInvoiceItems(rows), total, page),
      overdueCount,
    }),
  );
}

/** Old names of `scope` and `q`; a request that sends one is refused, not answered with the default tab or unsearched. */
const REMOVED_PARAMS = { tab: "scope", search: "q" } as const;

export async function GET(request: NextRequest) {
  try {
    const auth = await requireBackofficeSurface("invoices.read");
    if (auth.error) return auth.error;

    const sp = request.nextUrl.searchParams;
    const removed = removedParamResponse(sp, REMOVED_PARAMS);
    if (removed) return removed;
    const scope = invoiceScopeSchema.safeParse(sp.get("scope") ?? undefined);
    if (!scope.success) return invalidQuery();

    if (scope.data === "b2c") {
      return await consumerInvoices(
        sp,
        auth.session.user.role === "ADMIN",
        auth.session,
      );
    }
    return await orgInvoices(sp, auth.session);
  } catch (error) {
    reportSentryError(error, {
      subsystem: "payments",
      op: "admin.invoices.list",
      expected: false,
    });
    return NextResponse.json(
      { error: "Failed to fetch invoices" },
      { status: 500 },
    );
  }
}
