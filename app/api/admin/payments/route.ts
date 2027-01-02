import * as Sentry from "@sentry/nextjs";
import { NextRequest, NextResponse } from "next/server";
import { Prisma } from "@prisma/client";

import prisma from "@/lib/prisma";
import { requireBackofficeSurface } from "@/lib/auth-helpers";
import {
  CSV_EXPORT_ROW_CAP,
  csvExportResponse,
  csvOperatorTime,
  csvRupees,
  type CsvColumn,
} from "@/lib/backoffice/csv-export";
import { readPageParams } from "@/lib/backoffice/list-paging";
import {
  paymentListQuerySchema,
  paymentListWhere,
} from "@/lib/backoffice/money-list-filters";
import {
  refundedMarker,
  type PaymentListItem,
  type RefundedMarker,
} from "@/lib/backoffice/money-list-schemas";
import { PARTIAL_SEARCH_COUNT_CAP } from "@/lib/backoffice/money-search";
import { refuseListExport } from "@/lib/backoffice/list-export-gate";
import { opsActorOf, recordCsvExport } from "@/lib/backoffice/ops-action-log";
import { logPaymentView, paymentViewOf } from "@/lib/backoffice/payment-views";
import { removedParamResponse } from "@/lib/backoffice/removed-param";
import { BOOKING_TITLE_SELECT, bookingRefOf } from "@/lib/data/booking-title";
import { paymentGatewayLabel } from "@/lib/labels/money-labels";
import { SESSION_TYPE_LABEL } from "@/lib/labels/org-labels";
import { paymentStatusBadge } from "@/lib/labels/session-labels";
import { isDevelopmentMockPayment } from "@/lib/payments/operations/mock";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";

/** Allowlist: the payer instrument hashes, metadata and refund-owed notes never leave the server. */
const PAYMENT_LIST_SELECT = {
  id: true,
  amountPaise: true,
  paymentIntent: true,
  gatewayPaymentId: true,
  paymentGateway: true,
  paymentStatus: true,
  paymentMethod: true,
  isMockPayment: true,
  createdAt: true,
  user: { select: { id: true, name: true, email: true } },
  appointment: { select: BOOKING_TITLE_SELECT },
  digitalProductPurchase: { select: { product: { select: { title: true } } } },
  refunds: { where: { status: "SUCCEEDED" }, select: { amountPaise: true } },
  disputes: { select: { id: true } },
  consumerInvoice: {
    select: { id: true, invoiceNumber: true, issuedAt: true },
  },
} satisfies Prisma.PaymentSelect;

/** The one joined read behind a list page and its CSV export, newest first. */
const readPayments = (
  where: Prisma.PaymentWhereInput,
  range: { skip?: number; take: number },
) =>
  prisma.payment.findMany({
    relationLoadStrategy: "join",
    where,
    ...range,
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: PAYMENT_LIST_SELECT,
  });

type PaymentRow = Awaited<ReturnType<typeof readPayments>>[number];

/** Paise arrive as numbers; the payload type still says bigint. */
function refundedOf(p: PaymentRow): RefundedMarker | null {
  const refunded = p.refunds.reduce((sum, r) => sum + Number(r.amountPaise), 0);
  return refundedMarker(Number(p.amountPaise), refunded);
}

/** Field by field, so the body is the allowlist whatever the row carries. */
function toPaymentListItem(p: PaymentRow): PaymentListItem {
  return {
    id: p.id,
    amountPaise: Number(p.amountPaise),
    currency: SETTLEMENT_CURRENCY,
    paymentIntent: p.paymentIntent,
    gatewayPaymentId: p.gatewayPaymentId,
    paymentGateway: p.paymentGateway,
    paymentMethod: p.paymentMethod,
    paymentStatus: p.paymentStatus,
    isMockPayment: isDevelopmentMockPayment(p),
    createdAt: p.createdAt.toISOString(),
    buyer: p.user && {
      id: p.user.id,
      name: p.user.name,
      email: p.user.email,
    },
    booking: bookingRefOf(p.appointment),
    productTitle: p.digitalProductPurchase?.product.title ?? null,
    refunded: refundedOf(p),
    disputed: p.disputes.length > 0,
    consumerInvoice: p.consumerInvoice && {
      id: p.consumerInvoice.id,
      invoiceNumber: p.consumerInvoice.invoiceNumber,
      issuedAt: p.consumerInvoice.issuedAt.toISOString(),
    },
  };
}

/** Every column reads the list item, so a file holds nothing the list does not send. */
const REFUNDED_CSV: Record<RefundedMarker, string> = {
  PART: "Part refunded",
  FULL: "Refunded",
};

const PAYMENT_CSV_COLUMNS: CsvColumn<PaymentListItem>[] = [
  { header: "Created (IST)", cell: (p) => csvOperatorTime(p.createdAt) },
  { header: "Buyer name", cell: (p) => p.buyer?.name },
  { header: "Buyer email", cell: (p) => p.buyer?.email },
  {
    header: "Booking or product",
    cell: (p) => p.booking?.title ?? p.productTitle,
  },
  {
    header: "Booking type",
    cell: (p) => p.booking && SESSION_TYPE_LABEL[p.booking.type],
  },
  { header: "Amount", cell: (p) => csvRupees(p.amountPaise) },
  { header: "Currency", cell: (p) => p.currency },
  { header: "Status", cell: (p) => paymentStatusBadge(p.paymentStatus).label },
  { header: "Refunded", cell: (p) => p.refunded && REFUNDED_CSV[p.refunded] },
  { header: "Disputed", cell: (p) => (p.disputed ? "Yes" : "No") },
  { header: "Gateway", cell: paymentGatewayLabel },
  { header: "Mock payment", cell: (p) => (p.isMockPayment ? "Yes" : "No") },
  { header: "Invoice number", cell: (p) => p.consumerInvoice?.invoiceNumber },
  { header: "Order ID", cell: (p) => p.paymentIntent },
  { header: "Payment ID", cell: (p) => p.gatewayPaymentId },
  { header: "Record ID", cell: (p) => p.id },
];

/** Filters this list no longer has; a request that sends one is refused, not answered unfiltered. */
const REMOVED_PARAMS = { gateway: null, appointmentType: "type" } as const;

export async function GET(req: NextRequest) {
  try {
    const auth = await requireBackofficeSurface("payments.read");
    if (auth.error) return auth.error;

    const searchParams = req.nextUrl.searchParams;
    const removed = removedParamResponse(searchParams, REMOVED_PARAMS);
    if (removed) return removed;
    const query = paymentListQuerySchema.safeParse({
      status: searchParams.get("status") || undefined,
      type: searchParams.get("type") || undefined,
      search: searchParams.get("search") || undefined,
      orgId: searchParams.get("orgId") || undefined,
      format: searchParams.get("format") || undefined,
      from: searchParams.get("from") || undefined,
      to: searchParams.get("to") || undefined,
    });
    if (!query.success) {
      return NextResponse.json(
        { error: "Invalid query parameters", code: "INVALID_QUERY" },
        { status: 400 },
      );
    }
    const { where, partial } = paymentListWhere(query.data);

    // The list's own filter and order with no paging; one row past the cap shows the export is incomplete.
    if (query.data.format === "csv") {
      const refused = refuseListExport(auth.session);
      if (refused) return refused;
      const rows = await readPayments(where, { take: CSV_EXPORT_ROW_CAP + 1 });
      const { status, type, orgId, from, to, search } = query.data;
      await recordCsvExport({
        actor: opsActorOf(auth.session),
        surface: "payments.read",
        list: "payments",
        filters: {
          status: status ?? null,
          type: type ?? null,
          orgId: orgId ?? null,
          from: from ?? null,
          to: to ?? null,
          searchApplied: Boolean(search),
        },
        rowsRead: rows.length,
      });
      return csvExportResponse(
        "payments",
        rows.map(toPaymentListItem),
        PAYMENT_CSV_COLUMNS,
      );
    }

    const { page, limit, skip } = readPageParams(searchParams);
    // One joined list read and one count, whatever the page names.
    const [rows, total] = await Promise.all([
      readPayments(where, { skip, take: limit }),
      // A fragment search scans, so its count stops at the cap.
      prisma.payment.count({
        where,
        ...(partial ? { take: PARTIAL_SEARCH_COUNT_CAP } : {}),
      }),
    ]);

    const payments = rows.map(toPaymentListItem);
    // A search that leaves one person's payments opens that person's history; a list of several people's does not.
    const buyers = new Set(rows.map((p) => p.user.id));
    if (query.data.search && buyers.size === 1) {
      logPaymentView({
        ...paymentViewOf(req.headers),
        actorUserId: auth.session.user.id,
        screen: "search",
        customerUserIds: [...buyers],
      });
    }

    return NextResponse.json({
      payments,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    });
  } catch (error) {
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "admin" } },
    );
    console.error("Admin payments list error:", error);
    return NextResponse.json(
      { error: "Failed to fetch payments" },
      { status: 500 },
    );
  }
}
