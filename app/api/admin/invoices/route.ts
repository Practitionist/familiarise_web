import { NextRequest, NextResponse } from "next/server";
import type { Prisma } from "@prisma/client";

import prisma from "@/lib/prisma";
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
} from "@/lib/backoffice/invoice-list-filters";
import type {
  ConsumerInvoiceListItem,
  OrgInvoiceListItem,
} from "@/lib/backoffice/invoice-list-schemas";
import { readPageParams, type PageParams } from "@/lib/backoffice/list-paging";
import { OVERDUE_ORG_INVOICE_WHERE } from "@/lib/backoffice/queue-predicates";
import { BOOKING_TITLE_SELECT, bookingRefOf } from "@/lib/data/booking-title";
import {
  consumerInvoiceStatus,
  orgInvoiceStatus,
} from "@/lib/labels/backoffice-labels";
import { reportSentryError } from "@/lib/observability/report";
import { httpsHref } from "@/schemas/url";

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
  currency: true,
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
  gstin: true,
  subtotalPaise: true,
  cgstPaise: true,
  sgstPaise: true,
  igstPaise: true,
  totalPaise: true,
  displayCurrency: true,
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
    currency: inv.currency,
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

function toOrgInvoiceItem(inv: OrgInvoiceRow): OrgInvoiceListItem {
  return {
    id: inv.id,
    invoiceNumber: inv.invoiceNumber,
    status: inv.status,
    issuedAt: inv.issuedAt?.toISOString() ?? null,
    createdAt: inv.createdAt.toISOString(),
    dueDate: inv.dueDate.toISOString(),
    paidAt: inv.paidAt?.toISOString() ?? null,
    organization: inv.organization,
    gstin: inv.gstin,
    taxableValuePaise: Number(inv.subtotalPaise),
    cgstPaise: Number(inv.cgstPaise),
    sgstPaise: Number(inv.sgstPaise),
    igstPaise: Number(inv.igstPaise),
    totalPaise: Number(inv.totalPaise),
    currency: inv.displayCurrency,
    pdfUrl: orgInvoicePdfUrl(inv),
  };
}

/** The amounts every invoice states, as the table shows them. */
const amountColumns = <
  Row extends Pick<
    ConsumerInvoiceListItem,
    | "taxableValuePaise"
    | "cgstPaise"
    | "sgstPaise"
    | "igstPaise"
    | "totalPaise"
    | "currency"
  >,
>(): CsvColumn<Row>[] => [
  { header: "Taxable value", cell: (inv) => csvRupees(inv.taxableValuePaise) },
  { header: "CGST", cell: (inv) => csvRupees(inv.cgstPaise) },
  { header: "SGST", cell: (inv) => csvRupees(inv.sgstPaise) },
  { header: "IGST", cell: (inv) => csvRupees(inv.igstPaise) },
  { header: "Total", cell: (inv) => csvRupees(inv.totalPaise) },
  { header: "Currency", cell: (inv) => inv.currency },
];

/** Every column reads the list item, so a file holds nothing the list does not send. */
const CONSUMER_INVOICE_CSV_COLUMNS: CsvColumn<ConsumerInvoiceListItem>[] = [
  { header: "Invoice number", cell: (inv) => inv.invoiceNumber },
  { header: "Issued (IST)", cell: (inv) => csvOperatorTime(inv.issuedAt) },
  { header: "Buyer name", cell: (inv) => inv.buyer.name },
  { header: "Buyer email", cell: (inv) => inv.buyer.email },
  ...amountColumns<ConsumerInvoiceListItem>(),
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
  { header: "Status", cell: (inv) => orgInvoiceStatus(inv.status).label },
  { header: "Due (IST)", cell: (inv) => csvOperatorTime(inv.dueDate) },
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

async function consumerInvoices(sp: URLSearchParams, showEmail: boolean) {
  const query = consumerInvoiceQuerySchema.safeParse(rawQuery(sp));
  if (!query.success) return invalidQuery();
  const where = consumerInvoiceWhere(query.data);

  // The list's own filter and order with no paging; one row past the cap shows the export is incomplete.
  if (query.data.format === "csv") {
    const rows = await readConsumerInvoices(where, {
      take: CSV_EXPORT_ROW_CAP + 1,
    });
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

async function orgInvoices(sp: URLSearchParams) {
  const query = orgInvoiceQuerySchema.safeParse(rawQuery(sp));
  if (!query.success) return invalidQuery();
  const where = orgInvoiceWhere(query.data);

  if (query.data.format === "csv") {
    const rows = await readOrgInvoices(where, { take: CSV_EXPORT_ROW_CAP + 1 });
    return csvExportResponse(
      "invoices-b2b",
      rows.map(toOrgInvoiceItem),
      ORG_INVOICE_CSV_COLUMNS,
    );
  }

  const page = readPageParams(sp);
  const [rows, total, overdueCount] = await Promise.all([
    readOrgInvoices(where, { skip: page.skip, take: page.limit }),
    prisma.organizationInvoice.count({ where }),
    // Counted across every month and search, by the predicate the overdue filter lists.
    prisma.organizationInvoice.count({ where: OVERDUE_ORG_INVOICE_WHERE }),
  ]);
  return NextResponse.json({
    ...pageBody(rows.map(toOrgInvoiceItem), total, page),
    overdueCount,
  });
}

export async function GET(request: NextRequest) {
  try {
    const auth = await requireBackofficeSurface("invoices.read");
    if (auth.error) return auth.error;

    const sp = request.nextUrl.searchParams;
    const scope = invoiceScopeSchema.safeParse(sp.get("scope") ?? undefined);
    if (!scope.success) return invalidQuery();

    if (scope.data === "b2c") {
      return await consumerInvoices(sp, auth.session.user.role === "ADMIN");
    }
    return await orgInvoices(sp);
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
