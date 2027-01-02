/**
 * Admin Payouts API: list expert payouts (a page, or the filtered list as
 * CSV) and mint a payout batch.
 *
 * GET is a thin shell over `lib/api/operators/payouts.ts`; staff read it too
 * (`payouts.read`).
 */

import { PARTY_PROFILE_SELECT } from "@/lib/booking/list-selects";
import * as Sentry from "@sentry/nextjs";
import { NextRequest, NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { createPayoutBatch } from "@/lib/payments/payouts";
import { requireBackofficeSurface } from "@/lib/auth-helpers";
import {
  exportOperatorPayouts,
  getOperatorPayouts,
  type OperatorPayout,
  type OperatorPayoutFilters,
} from "@/lib/api/operators";
import { parseRequestBody } from "@/lib/api/parse";
import {
  csvExportResponse,
  csvOperatorTime,
  csvRupees,
  type CsvColumn,
} from "@/lib/backoffice/csv-export";
import { refuseListExport } from "@/lib/backoffice/list-export-gate";
import {
  opsActorOf,
  recordCsvExport,
  withOpsAction,
} from "@/lib/backoffice/ops-action-log";
import { assertMoneyOpsBudget } from "@/lib/backoffice/money-limit";
import { logPaymentView, paymentViewOf } from "@/lib/backoffice/payment-views";
import { removedParamResponse } from "@/lib/backoffice/removed-param";
import { gatewayLabel, payoutMethodLabel } from "@/lib/labels/money-labels";
import { payoutStatusBadge } from "@/lib/labels/session-labels";
import {
  adminPayoutBatchSchema,
  adminPayoutsQuerySchema,
} from "@/schemas/payouts";

/** Every column reads the list item, so a file holds nothing the list does not send. */
const PAYOUT_CSV_COLUMNS: CsvColumn<OperatorPayout>[] = [
  { header: "Created (IST)", cell: (p) => csvOperatorTime(p.createdAt) },
  { header: "Approved (IST)", cell: (p) => csvOperatorTime(p.approvedAt) },
  { header: "Paid (IST)", cell: (p) => csvOperatorTime(p.processedAt) },
  { header: "Expert name", cell: (p) => p.expertName },
  { header: "Expert email", cell: (p) => p.expertEmail },
  { header: "Amount", cell: (p) => csvRupees(p.amountPaise) },
  { header: "Currency", cell: (p) => p.currency },
  { header: "Status", cell: (p) => payoutStatusBadge(p.status).label },
  { header: "Instant", cell: (p) => (p.isInstant ? "Yes" : "No") },
  { header: "Method", cell: (p) => payoutMethodLabel(p.method) },
  { header: "Gateway", cell: (p) => gatewayLabel(p.provider) },
  { header: "Earnings", cell: (p) => p.earningsCount },
  { header: "Pay by (IST)", cell: (p) => csvOperatorTime(p.mustPayByAt) },
  { header: "Failure reason", cell: (p) => p.failureReason },
  { header: "Bank reference (UTR)", cell: (p) => p.gatewayUtr },
  { header: "Payout ID", cell: (p) => p.id },
];

/** A filter this list no longer has; a request that sends it is refused, not answered unfiltered. */
const REMOVED_PARAMS = { statusIn: "group" } as const;

/**
 * GET /api/admin/payouts
 * Expert payouts by status or status group, search, day range and kind;
 * `format=csv` answers with the same filtered list as a file.
 */
export async function GET(req: NextRequest) {
  try {
    const auth = await requireBackofficeSurface("payouts.read");
    if (auth.error) return auth.error;

    const { searchParams } = new URL(req.url);
    const removed = removedParamResponse(searchParams, REMOVED_PARAMS);
    if (removed) return removed;
    const { data: query, error: queryError } = parseRequestBody(
      adminPayoutsQuerySchema,
      {
        status: searchParams.get("status"),
        group: searchParams.get("group"),
        kind: searchParams.get("kind"),
        search: searchParams.get("search"),
        orgId: searchParams.get("orgId"),
        needsReconciliation: searchParams.get("needsReconciliation"),
        format: searchParams.get("format"),
        from: searchParams.get("from") || undefined,
        to: searchParams.get("to") || undefined,
        limit: searchParams.get("limit") ?? undefined,
        offset: searchParams.get("offset") ?? undefined,
      },
      "Invalid query parameters",
    );
    if (queryError) return queryError;
    const filters: OperatorPayoutFilters = {
      status: query.status ?? null,
      group: query.group ?? null,
      kind: query.kind ?? null,
      search: query.search,
      orgId: query.orgId,
      needsReconciliation: query.needsReconciliation === "1",
      from: query.from,
      to: query.to,
    };

    if (query.format === "csv") {
      const refused = refuseListExport(auth.session);
      if (refused) return refused;
      const rows = await exportOperatorPayouts(filters);
      await recordCsvExport({
        actor: opsActorOf(auth.session),
        surface: "payouts.read",
        list: "payouts",
        filters: {
          status: filters.status ?? null,
          group: filters.group ?? null,
          kind: filters.kind ?? null,
          orgId: filters.orgId ?? null,
          needsReconciliation: filters.needsReconciliation ?? false,
          from: filters.from ?? null,
          to: filters.to ?? null,
          searchApplied: Boolean(filters.search?.trim()),
        },
        rowsRead: rows.length,
      });
      return csvExportResponse("payouts", rows, PAYOUT_CSV_COLUMNS);
    }

    const result = await getOperatorPayouts({
      ...filters,
      limit: query.limit,
      offset: query.offset,
    });

    const experts = new Set(result.payouts.map((p) => p.expertUserId));
    if (filters.search?.trim() && experts.size === 1) {
      logPaymentView({
        ...paymentViewOf(req.headers),
        actorUserId: auth.session.user.id,
        screen: "payouts",
        customerUserIds: [...experts],
      });
    }
    return NextResponse.json(result, {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error) {
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "admin" } },
    );
    console.error("Error fetching payouts:", error);
    return NextResponse.json(
      { error: "Failed to fetch payouts" },
      { status: 500 },
    );
  }
}

/**
 * POST /api/admin/payouts — mint a payout batch for the named experts.
 * ADMIN, step-up, a reason and an ops log row; a retry re-mints nothing,
 * because the first run already claimed every READY earning.
 */
export const POST = withOpsAction(
  "payouts.manage",
  "payout.batchCreate",
  adminPayoutBatchSchema.shape,
  {
    mode: "gateway",
    target: () => ({ kind: "PayoutBatch", id: "new" }),
    run: async ({ body, actor }) => {
      await assertMoneyOpsBudget(actor.userId);
      const run = await createPayoutBatch(body.expertProfileIds, {
        createdBy: actor.userId,
      });
      const payouts = await prisma.expertPayout.findMany({
        where: { batchId: run.batchId },
        include: { expertProfile: PARTY_PROFILE_SELECT },
      });
      return {
        target: { kind: "PayoutBatch", id: run.batchId },
        after: {
          minted: run.minted,
          failed: run.failed,
          totalPaise: payouts.reduce((s, p) => s + Number(p.amountPaise), 0),
        },
        response: {
          success: true,
          batchId: run.batchId,
          minted: run.minted,
          failed: run.failed,
          payoutsCreated: payouts.length,
          payouts: payouts.map((p) => ({
            id: p.id,
            expertName: p.expertProfile.user.name,
            amountPaise: p.amountPaise,
            status: p.status,
          })),
        },
      };
    },
  },
  { stepUp: true },
);
