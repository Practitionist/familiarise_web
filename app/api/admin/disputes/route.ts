import * as Sentry from "@sentry/nextjs";
import { NextRequest, NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { Prisma, PlatformRole } from "@prisma/client";
import { requireBackofficeSurface } from "@/lib/auth-helpers";
import { hasBackofficePermission } from "@/lib/auth/backoffice-permissions";
import {
  CSV_EXPORT_ROW_CAP,
  csvExportResponse,
  csvOperatorTime,
  csvRupees,
  type CsvColumn,
} from "@/lib/backoffice/csv-export";
import {
  DISPUTE_STATE_BADGE,
  disputeStateOf,
} from "@/lib/backoffice/dispute-states";
import {
  DISPUTE_RECEIPT_SELECT,
  disputeReceiptOf,
  disputeReceiptText,
} from "@/lib/backoffice/dispute-receipt";
import { readPageParams } from "@/lib/backoffice/list-paging";
import {
  disputeListQuerySchema,
  disputeListWhere,
  disputesDueThisWeekWhere,
  type DisputeOrder,
} from "@/lib/backoffice/money-list-filters";
import { PARTIAL_SEARCH_COUNT_CAP } from "@/lib/backoffice/money-search";
import type { DisputeListItem } from "@/lib/backoffice/money-list-schemas";
import { refuseListExport } from "@/lib/backoffice/list-export-gate";
import { opsActorOf, recordCsvExport } from "@/lib/backoffice/ops-action-log";
import { removedParamResponse } from "@/lib/backoffice/removed-param";
import { RESPONSE_DUE_DISPUTE_STATUSES } from "@/lib/backoffice/queue-predicates";
import { BOOKING_TITLE_SELECT, bookingRefOf } from "@/lib/data/booking-title";
import { disputeReasonText } from "@/lib/labels/money-labels";
import { z } from "zod";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";

/** List rows never carry evidence, billing details or internal notes; the payer's email follows the detail view's `disputes.manage` gate. */
const disputeListSelect = (withEmail: boolean) =>
  ({
    id: true,
    disputeId: true,
    amountPaise: true,
    status: true,
    reason: true,
    paymentGateway: true,
    dueAt: true,
    createdAt: true,
    evidenceSubmittedAt: true,
    assignedTo: { select: { id: true, name: true } },
    ...DISPUTE_RECEIPT_SELECT,
    payment: {
      select: {
        id: true,
        paymentIntent: true,
        gatewayPaymentId: true,
        user: { select: { id: true, name: true, email: withEmail } },
        appointment: { select: BOOKING_TITLE_SELECT },
      },
    },
  }) satisfies Prisma.DisputeSelect;

const BY_DEADLINE: Prisma.DisputeOrderByWithRelationInput[] = [
  { dueAt: { sort: "asc", nulls: "last" } },
  { createdAt: "desc" },
  { id: "desc" },
];
const NEWEST_FIRST: Prisma.DisputeOrderByWithRelationInput[] = [
  { createdAt: "desc" },
  { id: "desc" },
];

interface DisputeRead {
  where: Prisma.DisputeWhereInput;
  order: DisputeOrder;
  skip: number;
  take: number;
  withEmail: boolean;
  /** Set for a page under a fragment search, which scans: the waiting-first count stops here. An export sets none. */
  countCap?: number;
}

const readOrdered = (
  read: Pick<DisputeRead, "where" | "withEmail">,
  orderBy: Prisma.DisputeOrderByWithRelationInput[],
  range: { skip: number; take: number },
) =>
  prisma.dispute.findMany({
    relationLoadStrategy: "join",
    where: read.where,
    ...range,
    orderBy,
    select: disputeListSelect(read.withEmail),
  });

/** One page in the list's order: disputes waiting on a response first by deadline, the rest newest first. */
async function readDisputes(read: DisputeRead) {
  const { where, skip, take } = read;
  if (read.order !== "split") {
    return readOrdered(
      read,
      read.order === "deadline" ? BY_DEADLINE : NEWEST_FIRST,
      { skip, take },
    );
  }
  // AND, not spread: the caller's own status set must survive the split.
  const waiting: Prisma.DisputeWhereInput = {
    AND: [where, { status: { in: RESPONSE_DUE_DISPUTE_STATUSES } }],
  };
  const rest: Prisma.DisputeWhereInput = {
    AND: [where, { status: { notIn: RESPONSE_DUE_DISPUTE_STATUSES } }],
  };
  const waitingCount = await prisma.dispute.count({
    where: waiting,
    ...(read.countCap ? { take: read.countCap } : {}),
  });
  const waitingTake = Math.max(0, Math.min(take, waitingCount - skip));
  const restTake = take - waitingTake;
  const [first, after] = await Promise.all([
    waitingTake > 0
      ? readOrdered({ ...read, where: waiting }, BY_DEADLINE, {
          skip,
          take: waitingTake,
        })
      : [],
    restTake > 0
      ? readOrdered({ ...read, where: rest }, NEWEST_FIRST, {
          skip: Math.max(0, skip - waitingCount),
          take: restTake,
        })
      : [],
  ]);
  return [...first, ...after];
}

type DisputeRow = Awaited<ReturnType<typeof readOrdered>>[number];

/** Field by field, so the body is the allowlist whatever the row carries. */
function toDisputeListItem({ payment, ...d }: DisputeRow): DisputeListItem {
  return {
    id: d.id,
    disputeId: d.disputeId,
    amountPaise: Number(d.amountPaise),
    currency: SETTLEMENT_CURRENCY,
    status: d.status,
    reason: d.reason,
    paymentGateway: d.paymentGateway,
    dueAt: d.dueAt?.toISOString() ?? null,
    createdAt: d.createdAt.toISOString(),
    evidenceSubmittedAt: d.evidenceSubmittedAt?.toISOString() ?? null,
    assignedTo: d.assignedTo,
    receipt: disputeReceiptOf(d),
    payment: payment && {
      id: payment.id,
      paymentIntent: payment.paymentIntent,
      gatewayPaymentId: payment.gatewayPaymentId,
      buyer: {
        id: payment.user.id,
        name: payment.user.name,
        email: payment.user.email ?? null,
      },
      booking: bookingRefOf(payment.appointment),
    },
  };
}

/** Every column reads the list item, so a file holds nothing the list does not send. */
const DISPUTE_CSV_COLUMNS: CsvColumn<DisputeListItem>[] = [
  { header: "Opened (IST)", cell: (d) => csvOperatorTime(d.createdAt) },
  { header: "Respond by (IST)", cell: (d) => csvOperatorTime(d.dueAt) },
  {
    header: "Payer name",
    cell: (d) => d.payment?.buyer?.name ?? d.receipt?.organization?.name,
  },
  { header: "Payer email", cell: (d) => d.payment?.buyer?.email },
  {
    header: "Booking",
    cell: (d) =>
      d.payment?.booking?.title ??
      (d.receipt ? disputeReceiptText(d.receipt) : null),
  },
  { header: "Amount", cell: (d) => csvRupees(d.amountPaise) },
  { header: "Currency", cell: (d) => d.currency },
  {
    header: "State",
    cell: (d) => DISPUTE_STATE_BADGE[disputeStateOf(d.status)].label,
  },
  { header: "Reason", cell: (d) => disputeReasonText(d.reason) },
  { header: "Dispute ID", cell: (d) => d.disputeId },
  {
    header: "Payment ID",
    cell: (d) => d.payment?.gatewayPaymentId ?? d.receipt?.gatewayPaymentId,
  },
  { header: "Order ID", cell: (d) => d.payment?.paymentIntent },
  { header: "Payment record ID", cell: (d) => d.payment?.id },
  { header: "Record ID", cell: (d) => d.id },
];

/** Filters this list no longer has; a request that sends one is refused, not answered unfiltered. */
const REMOVED_PARAMS = { status: "state", gateway: null } as const;

export async function GET(req: NextRequest) {
  try {
    const auth = await requireBackofficeSurface("disputes.read");
    if (auth.error) return auth.error;

    const searchParams = req.nextUrl.searchParams;
    const removed = removedParamResponse(searchParams, REMOVED_PARAMS);
    if (removed) return removed;
    const query = disputeListQuerySchema.safeParse({
      state: searchParams.get("state") || undefined,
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

    const role = z.nativeEnum(PlatformRole).safeParse(auth.session.user.role);
    const withEmail =
      role.success && hasBackofficePermission(role.data, "disputes.manage");
    // A viewer who is not sent payer emails cannot search by them either.
    const { where, partial, order } = disputeListWhere(query.data, {
      email: withEmail,
    });

    // The list's own filter and order with no paging; one row past the cap shows the export is incomplete.
    // It counts every waiting dispute, so none is left out of the file: the fragment-search cap is a page's only.
    if (query.data.format === "csv") {
      const refused = refuseListExport(auth.session);
      if (refused) return refused;
      const rows = await readDisputes({
        where,
        order,
        skip: 0,
        take: CSV_EXPORT_ROW_CAP + 1,
        withEmail,
      });
      const { state, orgId, from, to, search } = query.data;
      await recordCsvExport({
        actor: opsActorOf(auth.session),
        surface: "disputes.read",
        list: "disputes",
        filters: {
          state: state ?? null,
          orgId: orgId ?? null,
          from: from ?? null,
          to: to ?? null,
          searchApplied: Boolean(search),
        },
        rowsRead: rows.length,
      });
      return csvExportResponse(
        "disputes",
        rows.map(toDisputeListItem),
        DISPUTE_CSV_COLUMNS,
      );
    }

    const { page, limit, skip } = readPageParams(searchParams);
    const countCap = partial ? PARTIAL_SEARCH_COUNT_CAP : undefined;
    const [total, dueThisWeek, rows] = await Promise.all([
      // A fragment search scans, so its count stops at the cap.
      prisma.dispute.count({ where, ...(countCap ? { take: countCap } : {}) }),
      prisma.dispute.count({ where: disputesDueThisWeekWhere(new Date()) }),
      readDisputes({ where, order, skip, take: limit, withEmail, countCap }),
    ]);

    return NextResponse.json({
      disputes: rows.map(toDisputeListItem),
      total,
      dueThisWeek,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    });
  } catch (error) {
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "admin" } },
    );
    console.error("Admin disputes list error:", error);
    return NextResponse.json(
      { error: "Failed to fetch disputes" },
      { status: 500 },
    );
  }
}
