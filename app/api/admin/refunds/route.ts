import {
  assertTypedConfirm,
  typedConfirmShape,
} from "@/lib/backoffice/typed-confirm-door";
import { TYPED_CONFIRM_WORDS, needsTypedConfirm } from "@/lib/ui/typed-confirm";
import * as Sentry from "@sentry/nextjs";
import { z } from "zod";
import { NextRequest, NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { Prisma, RefundStatus, PaymentGateway } from "@prisma/client";
import { requireBackofficeSurface } from "@/lib/auth-helpers";
import {
  CSV_EXPORT_ROW_CAP,
  csvExportResponse,
  csvOperatorTime,
  csvRupees,
  type CsvColumn,
} from "@/lib/backoffice/csv-export";
import { listDateRangeShape } from "@/lib/backoffice/list-date-range";
import { refuseListExport } from "@/lib/backoffice/list-export-gate";
import { readPageParams } from "@/lib/backoffice/list-paging";
import { refundStatusDayWhere } from "@/lib/backoffice/money-list-filters";
import type {
  PersonRef,
  RefundListItem,
} from "@/lib/backoffice/money-list-schemas";
import {
  PARTIAL_SEARCH_COUNT_CAP,
  refundSearch,
} from "@/lib/backoffice/money-search";
import { refundRequesters } from "@/lib/backoffice/refund-requesters";
import { BOOKING_TITLE_SELECT, bookingRefOf } from "@/lib/data/booking-title";
import { gatewayLabel } from "@/lib/labels/money-labels";
import { SESSION_TYPE_LABEL } from "@/lib/labels/org-labels";
import { refundStatusBadge } from "@/lib/labels/session-labels";
import {
  refundBookingPayment,
  type BookingRefundResult,
} from "@/lib/payments/operations/booking-refund";
import { RefundReplayExpiredError } from "@/lib/payments/operations/refund";
import {
  classSeriesLedgers,
  quoteWholeEventRefunds,
  refundWholeEventPayments,
} from "@/lib/payments/operations/event-refunds";
import { reportSentryMessage } from "@/lib/observability/report";
import {
  opsActorOf,
  recordCsvExport,
  withOpsAction,
  type PricedRequest,
} from "@/lib/backoffice/ops-action-log";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import { assertMoneyOpsBudget } from "@/lib/backoffice/money-limit";
import {
  assertNotAboveCleared,
  assertQuoteUnchanged,
  clearedRefundPaise,
  fullRefundAmount,
  refundablePaymentPaise,
  refundInFlightOr,
  refundUnderKeyOr,
} from "@/lib/backoffice/refund-doors";
import {
  assertRefundDoorOpen,
  assertTopUpOfPayment,
  type RefundDoorRequest,
} from "@/lib/backoffice/refund-eligibility";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";
import {
  refundPurposeSchema,
  type RefundPurposeChoice,
} from "@/schemas/refund-purpose";
import { reportSeatSessionsUnknownFrom } from "@/lib/booking/seat-sessions-unknown";

/** One refund per dialog: a replay collapses on `Refund.dedupeKey @unique`, scoped to the admin and the payment. */
function paymentRefundKey(
  actorUserId: string,
  paymentId: string,
  idempotencyKey: string,
): string {
  return `admin-refund:${actorUserId}:${paymentId}:${idempotencyKey}`;
}

/** A single-payment refund as the door checks it. */
const doorRequest = (body: {
  amountPaise?: number;
  paysTopUp?: string;
  purpose?: RefundPurposeChoice;
}): RefundDoorRequest => ({
  amountPaise: body.amountPaise,
  moneyOnly: body.amountPaise !== undefined && !body.paysTopUp,
  purpose: body.purpose,
});

const RefundFiltersSchema = z.object({
  status: z.nativeEnum(RefundStatus).optional(),
  gateway: z.nativeEnum(PaymentGateway).optional(),
  search: z.string().trim().max(200).optional(),
  format: z.enum(["csv"]).optional(),
  ...listDateRangeShape,
});

/** Allowlist: gateway metadata and failure text never leave the server. */
const REFUND_LIST_SELECT = {
  id: true,
  refundId: true,
  amountPaise: true,
  status: true,
  reason: true,
  paymentGateway: true,
  createdAt: true,
  // Read for who started the refund; the object itself is never sent.
  metadata: true,
  supportRecommendation: {
    select: { case: { select: { id: true, referenceNumber: true } } },
  },
  payment: {
    select: {
      id: true,
      paymentIntent: true,
      gatewayPaymentId: true,
      user: { select: { id: true, name: true, email: true } },
      appointment: { select: BOOKING_TITLE_SELECT },
    },
  },
} satisfies Prisma.RefundSelect;

/** The one joined read behind a list page and its CSV export, newest first. */
const readRefunds = (
  where: Prisma.RefundWhereInput,
  range: { skip?: number; take: number },
) =>
  prisma.refund.findMany({
    relationLoadStrategy: "join",
    where,
    ...range,
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: REFUND_LIST_SELECT,
  });

/** Field by field, so the body is the allowlist whatever the row carries. */
function toRefundListItem(
  { payment, ...r }: Awaited<ReturnType<typeof readRefunds>>[number],
  requesters: Map<string, PersonRef>,
): RefundListItem {
  return {
    id: r.id,
    refundId: r.refundId,
    amountPaise: Number(r.amountPaise),
    currency: SETTLEMENT_CURRENCY,
    status: r.status,
    reason: r.reason,
    paymentGateway: r.paymentGateway,
    createdAt: r.createdAt.toISOString(),
    requestedBy: requesters.get(r.id) ?? null,
    supportCase: r.supportRecommendation?.case ?? null,
    payment: payment && {
      id: payment.id,
      paymentIntent: payment.paymentIntent,
      gatewayPaymentId: payment.gatewayPaymentId,
      buyer: payment.user && {
        id: payment.user.id,
        name: payment.user.name,
        email: payment.user.email,
      },
      booking: bookingRefOf(payment.appointment),
    },
  };
}

/** Every column reads the list item, so a file holds nothing the list does not send. */
const REFUND_CSV_COLUMNS: CsvColumn<RefundListItem>[] = [
  { header: "Created (IST)", cell: (r) => csvOperatorTime(r.createdAt) },
  { header: "Buyer name", cell: (r) => r.payment?.buyer?.name },
  { header: "Buyer email", cell: (r) => r.payment?.buyer?.email },
  { header: "Booking", cell: (r) => r.payment?.booking?.title },
  {
    header: "Booking type",
    cell: (r) =>
      r.payment?.booking && SESSION_TYPE_LABEL[r.payment.booking.type],
  },
  { header: "Amount", cell: (r) => csvRupees(r.amountPaise) },
  { header: "Currency", cell: (r) => r.currency },
  { header: "Status", cell: (r) => refundStatusBadge(r.status).label },
  { header: "Reason", cell: (r) => r.reason },
  {
    header: "Requested by",
    cell: (r) => r.requestedBy?.name ?? r.requestedBy?.email,
  },
  { header: "Support case", cell: (r) => r.supportCase?.referenceNumber },
  { header: "Gateway", cell: (r) => gatewayLabel(r.paymentGateway) },
  { header: "Refund ID", cell: (r) => r.refundId },
  { header: "Payment ID", cell: (r) => r.payment?.gatewayPaymentId },
  { header: "Order ID", cell: (r) => r.payment?.paymentIntent },
  { header: "Payment record ID", cell: (r) => r.payment?.id },
  { header: "Record ID", cell: (r) => r.id },
];

export async function GET(req: NextRequest) {
  try {
    const auth = await requireBackofficeSurface("refunds.read");
    if (auth.error) return auth.error;

    const searchParams = req.nextUrl.searchParams;
    const filters = RefundFiltersSchema.safeParse({
      status: searchParams.get("status") || undefined,
      gateway: searchParams.get("gateway") || undefined,
      search: searchParams.get("search") || undefined,
      format: searchParams.get("format") || undefined,
      from: searchParams.get("from") || undefined,
      to: searchParams.get("to") || undefined,
    });
    if (!filters.success) {
      return NextResponse.json(
        { error: "Invalid query parameters", code: "INVALID_QUERY" },
        { status: 400 },
      );
    }
    const { status, gateway, search, format, from, to } = filters.data;

    const found = search ? refundSearch(search) : null;
    const where: Prisma.RefundWhereInput = {
      ...refundStatusDayWhere({ status, from, to }),
      ...(gateway ? { paymentGateway: gateway } : {}),
      ...found?.where,
    };

    // The list's own filter and order with no paging; one row past the cap shows the export is incomplete.
    if (format === "csv") {
      const refused = refuseListExport(auth.session);
      if (refused) return refused;
      const rows = await readRefunds(where, { take: CSV_EXPORT_ROW_CAP + 1 });
      const requesters = await refundRequesters(rows);
      await recordCsvExport({
        actor: opsActorOf(auth.session),
        surface: "refunds.read",
        list: "refunds",
        filters: {
          status: status ?? null,
          gateway: gateway ?? null,
          from: from ?? null,
          to: to ?? null,
          searchApplied: Boolean(search),
        },
        rowsRead: rows.length,
      });
      return csvExportResponse(
        "refunds",
        rows.map((row) => toRefundListItem(row, requesters)),
        REFUND_CSV_COLUMNS,
      );
    }

    const { page, limit, skip } = readPageParams(searchParams);
    // The status counts are dashboard-wide, unfiltered by search or gateway.
    const [rows, total, pendingCount, failedCount] = await Promise.all([
      readRefunds(where, { skip, take: limit }),
      // A fragment search scans, so its count stops at the cap.
      prisma.refund.count({
        where,
        ...(found?.partial ? { take: PARTIAL_SEARCH_COUNT_CAP } : {}),
      }),
      prisma.refund.count({ where: { status: "PENDING" } }),
      prisma.refund.count({ where: { status: "FAILED" } }),
    ]);

    const requesters = await refundRequesters(rows);
    const refunds = rows.map((row) => toRefundListItem(row, requesters));

    return NextResponse.json({
      refunds,
      total,
      stats: { pendingCount, failedCount },
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    });
  } catch (error) {
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "admin" } },
    );
    console.error("Admin refunds list error:", error);
    return NextResponse.json(
      { error: "Failed to fetch refunds" },
      { status: 500 },
    );
  }
}

const IDEMPOTENCY_KEY = z.string().trim().min(10).max(255);

/** A single-payment refund: a full one sends what was priced, refused if the balance moved since. */
async function refundOnePayment(
  body: {
    paymentId: string;
    idempotencyKey: string;
    amountPaise?: number;
    paysTopUp?: string;
    purpose?: RefundPurposeChoice;
    reason: string;
  },
  actorUserId: string,
  priced: PricedRequest | undefined,
) {
  const { paymentId } = body;
  assertTopUpOfPayment({ paymentId, paysTopUp: body.paysTopUp });
  const dedupeKey = paymentRefundKey(
    actorUserId,
    paymentId,
    body.idempotencyKey,
  );
  // The issue door's eligibility: a free seat, a spent credit or a live dispute never reaches the writer.
  const replay = await assertRefundDoorOpen(
    paymentId,
    dedupeKey,
    doorRequest(body),
  );
  if (priced?.replay && !replay) throw new RefundReplayExpiredError();
  const answered = (result: BookingRefundResult, replayed = !!replay) => ({
    target: refundTarget(body),
    // A key that already has its refund moves no money: the log row says so.
    after: {
      ...result,
      purpose: body.purpose ?? null,
      ...(replayed ? { replayed } : {}),
    },
    response: { kind: "payment", result },
  });
  let amountPaise = body.amountPaise;
  if (!replay && amountPaise === undefined) {
    // A full refund sends what was priced, refused if the balance moved since.
    const cleared = clearedRefundPaise(priced);
    try {
      assertQuoteUnchanged(cleared, await refundablePaymentPaise(paymentId));
    } catch (err) {
      return answered(
        await refundUnderKeyOr(err, dedupeKey, { paymentId }),
        true,
      );
    }
    amountPaise = await fullRefundAmount(paymentId, cleared);
  }
  const result = await refundBookingPayment({
    paymentId,
    amountPaise,
    reason: `admin refund: ${body.reason}`,
    initiatedByUserId: actorUserId,
    dedupeKey,
    // A partial admin refund is not a cancellation; one that returns the rest ends the seat.
    keepSeatIfPartial: true,
    settlesOwedByHand: true,
    purpose: body.purpose,
    paysTopUp: body.paysTopUp,
    // A replay, whether pricing or the run saw it, may only answer the stored refund.
    replayOnly: priced?.replay === true || !!replay,
  }).catch((err: unknown) =>
    refundInFlightOr(err, dedupeKey, {
      paymentId,
      amountPaise,
      purpose: body.purpose,
    }),
  );
  return answered(result);
}

/** This door's own seat keys: a retry reuses them, and they never collide with the series-cancel doors' keys. */
const EVENT_REFUND_PREFIX = "admin-event-refund";

/** The class ledger nets each seat to what the series did not deliver; a webinar refunds in full, so it has none. */
const eventLedgers = (kind: "class" | "webinar", eventId: string) =>
  kind === "class"
    ? classSeriesLedgers(eventId).catch(async (error: unknown) => {
        await reportSeatSessionsUnknownFrom(error);
        throw error;
      })
    : null;

/** The cash a whole-event refund would send now, by the run's own seat plan: its price. */
async function eventRefundPaise(
  kind: "class" | "webinar",
  eventId: string,
): Promise<number> {
  const ledgers = await eventLedgers(kind, eventId);
  const quote = await quoteWholeEventRefunds(
    kind,
    eventId,
    ledgers,
    EVENT_REFUND_PREFIX,
  );
  return quote.owedPaise;
}

/** A whole-event refund: never more than was priced, and one alert when it sends less. */
async function refundWholeEvent(
  kind: "class" | "webinar",
  eventId: string,
  reason: string,
  actorUserId: string,
  priced: PricedRequest | undefined,
) {
  const cleared = clearedRefundPaise(priced);
  const ledgers = await eventLedgers(kind, eventId);
  const summary = await refundWholeEventPayments(
    kind,
    eventId,
    `admin whole-event refund: ${reason}`,
    actorUserId,
    {
      ledgers: ledgers ?? undefined,
      dedupeKeyPrefix: EVENT_REFUND_PREFIX,
      // A class seat is sized as a seat released now; a webinar seat keeps its whole balance, which already nets every refund.
      releasedAt: new Date(),
      // A larger plan than was cleared is refused before any seat is stamped.
      assertPlanned: (plannedPaise) =>
        assertNotAboveCleared(cleared, plannedPaise),
    },
  );
  if (summary.plannedPaise < cleared) {
    // One alert per run, never one per seat.
    reportSentryMessage(`whole-${kind} refund sent less than was cleared`, {
      subsystem: "payments",
      op: "refund.event.below-cleared",
      level: "warning",
      extra: {
        eventKind: kind,
        eventId,
        clearedPaise: cleared,
        plannedPaise: summary.plannedPaise,
      },
    });
  }
  return summary;
}

// Admin-initiated refund (#776 §C). Exactly one target: a single payment, or a
// whole class/webinar (every attendee). Both go through the refund front doors
// (#1319): a single payment via refundBookingPayment, which splits gateway,
// org-funded (in-ledger) and credit rails; events fan out through the reversal engine.
// `idempotencyKey` is the Idempotency-Key header, carried in the body.
const refundDoor = withOpsAction(
  "refunds.manage",
  (b) => (b.paymentId ? "refund.issue" : "refund.event"),
  {
    idempotencyKey: IDEMPOTENCY_KEY,
    paymentId: z.string().min(1).optional(),
    classId: z.string().min(1).optional(),
    webinarId: z.string().min(1).optional(),
    amountPaise: z.number().int().positive().optional(),
    /** The held top-up (its event key) this single-payment refund pays. */
    paysTopUp: z.string().min(1).optional(),
    /** What an amount refunded on a plan is for; required there, refused anywhere else. */
    purpose: refundPurposeSchema.optional(),
    ...typedConfirmShape,
  },
  {
    mode: "gateway",
    target: ({ body }) => refundTarget(body),
    run: async ({ body, actor, priced }) => {
      const targets = [body.paymentId, body.classId, body.webinarId];
      if (targets.filter(Boolean).length !== 1) {
        throw new OpsRefusal(
          "INVALID_BODY",
          "Provide exactly one of paymentId, classId, webinarId",
          400,
        );
      }
      if (body.amountPaise && !body.paymentId) {
        throw new OpsRefusal(
          "INVALID_BODY",
          "amountPaise applies only to a single paymentId refund",
          400,
        );
      }
      await assertMoneyOpsBudget(actor.userId);

      const { paymentId } = body;
      if (body.purpose && !paymentId) {
        throw new OpsRefusal(
          "INVALID_BODY",
          "purpose applies only to a single paymentId refund",
          400,
        );
      }
      if (body.paysTopUp && !paymentId) {
        throw new OpsRefusal(
          "INVALID_BODY",
          "paysTopUp applies only to a single paymentId refund",
          400,
        );
      }
      if (paymentId) {
        return refundOnePayment({ ...body, paymentId }, actor.userId, priced);
      }

      const eventKind = body.classId ? "class" : "webinar";
      const eventId = (body.classId ?? body.webinarId)!;
      const summary = await refundWholeEvent(
        eventKind,
        eventId,
        body.reason,
        actor.userId,
        priced,
      );
      // #1583 C-P0-03 — every rail clamps to the refundable balance, so a
      // repeat answers 200 with nothing refunded, never a second cascade.
      const alreadyRefunded =
        summary.alreadyRefunded && summary.refundsIssued === 0;
      const { nothingToRefund } = summary;
      let response: Record<string, unknown> = { kind: eventKind, summary };
      if (nothingToRefund) {
        response = {
          ...response,
          nothingToRefund: true,
          refunded: 0,
          message:
            "Every seat on this event was free, so there is nothing to refund.",
        };
      } else if (alreadyRefunded) {
        response = { ...response, alreadyRefunded: true, refunded: 0 };
      }
      return {
        target: refundTarget(body),
        after: {
          refundsIssued: summary.refundsIssued,
          refundedPaise: summary.refundedPaise,
          committedPaise: summary.committedPaise,
          committedPendingPaise: summary.committedPendingPaise,
          alreadyRefunded,
          nothingToRefund,
        },
        response,
      };
    },
  },
  {
    stepUp: true,
    // REFUND is typed for a single payment priced at or above the typed-confirm line, and always for a whole event.
    price: async (body, { actor }) => {
      if (body.paymentId) {
        // A refund the door would refuse is refused before it is priced.
        const replay = await assertRefundDoorOpen(
          body.paymentId,
          paymentRefundKey(actor.userId, body.paymentId, body.idempotencyKey),
          doorRequest(body),
        );
        // A matching replay moves no money: the door answers the stored refund.
        if (replay) return { amountPaise: 0, replay: true };
        const priced =
          body.amountPaise ?? (await refundablePaymentPaise(body.paymentId));
        assertTypedConfirm(
          body.confirm,
          TYPED_CONFIRM_WORDS.refund,
          needsTypedConfirm(priced),
        );
        return priced;
      }
      assertTypedConfirm(body.confirm, TYPED_CONFIRM_WORDS.refund, true);
      if (body.classId) return eventRefundPaise("class", body.classId);
      if (body.webinarId) return eventRefundPaise("webinar", body.webinarId);
      return 0;
    },
  },
);

function refundTarget(body: {
  paymentId?: string;
  classId?: string;
  webinarId?: string;
}): { kind: string; id: string } {
  if (body.paymentId) return { kind: "Payment", id: body.paymentId };
  if (body.classId) return { kind: "Class", id: body.classId };
  return { kind: "Webinar", id: body.webinarId ?? "unknown" };
}

const jsonObject = z.record(z.string(), z.unknown());

/**
 * POST — ADMIN, step-up, a typed reason, an ops log row, and a required
 * `Idempotency-Key` header that becomes the refund's dedupe key.
 */
export async function POST(
  req: NextRequest,
  route: { params: Promise<unknown> },
) {
  const key = IDEMPOTENCY_KEY.safeParse(req.headers.get("idempotency-key"));
  if (!key.success) {
    return NextResponse.json(
      {
        error:
          "An Idempotency-Key header (10–255 characters) is required, one per refund dialog.",
        code: "IDEMPOTENCY_KEY_REQUIRED",
      },
      { status: 400 },
    );
  }
  const body = jsonObject.safeParse(await req.json().catch(() => ({})));
  const forwarded = new NextRequest(req.url, {
    method: "POST",
    headers: req.headers,
    body: JSON.stringify({
      ...(body.success ? body.data : {}),
      idempotencyKey: key.data,
    }),
  });
  return refundDoor(forwarded, route);
}
