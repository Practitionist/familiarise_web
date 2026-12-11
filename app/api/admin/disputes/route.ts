import * as Sentry from "@sentry/nextjs";
import { NextRequest, NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import {
  Prisma,
  DisputeStatus,
  PaymentGateway,
  PlatformRole,
} from "@prisma/client";
import { requireBackofficeSurface } from "@/lib/auth-helpers";
import { hasBackofficePermission } from "@/lib/auth/backoffice-permissions";
import {
  disputeSearch,
  PARTIAL_SEARCH_COUNT_CAP,
} from "@/lib/backoffice/money-search";
import {
  disputeStatusFilterSchema,
  OPEN_DISPUTES_FILTER,
  type DisputeListItem,
  type UrgentEvidence,
} from "@/lib/backoffice/money-list-schemas";
import {
  evidenceRefusal,
  type EvidenceRefusalCode,
} from "@/lib/payments/dispute-status";
import { BOOKING_TITLE_SELECT, bookingRefOf } from "@/lib/data/booking-title";
import {
  OPEN_DISPUTE_STATUSES,
  OPEN_DISPUTE_WHERE,
} from "@/lib/backoffice/queue-predicates";
import * as z from "zod";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";

const adminDisputesQuerySchema = z.object({
  status: disputeStatusFilterSchema.optional(),
  gateway: z
    .enum(["STRIPE", "RAZORPAY"] as const satisfies readonly PaymentGateway[])
    .optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce
    .number()
    .int()
    .transform((n) => Math.min(100, Math.max(1, n)))
    .default(20),
});

const ACTIONABLE_OPEN_STATUSES: DisputeStatus[] = OPEN_DISPUTE_STATUSES.filter(
  (s) => s !== "UNDER_REVIEW",
);

/** List rows never carry evidence, billing details or internal notes; the buyer's email follows the detail view's `disputes.manage` gate. */
const disputeListSelect = (withEmail: boolean) =>
  ({
    id: true,
    disputeId: true,
    amountPaise: true,
    status: true,
    reason: true,
    paymentGateway: true,
    paymentId: true,
    dueAt: true,
    isChargeRefundable: true,
    evidenceSubmittedAt: true,
    assignedToUserId: true,
    createdAt: true,
    updatedAt: true,
    payment: {
      select: {
        id: true,
        paymentIntent: true,
        user: { select: { id: true, name: true, email: withEmail } },
        appointment: { select: BOOKING_TITLE_SELECT },
      },
    },
  }) satisfies Prisma.DisputeSelect;

const EVIDENCE_BUCKET = {
  NOT_RAZORPAY: "otherGateway",
  EVIDENCE_DEADLINE_PASSED: "deadlinePassed",
  DISPUTE_NOT_OPEN: "notOpen",
} as const satisfies Record<EvidenceRefusalCode, keyof UrgentEvidence>;

const URGENT_WINDOW_MS = 3 * 24 * 60 * 60 * 1000;

/**
 * The open disputes due within three days, overdue included, counted by status and gateway and split by the
 * evidence door's own answer, so the banner never promises what it refuses.
 */
async function urgentByEvidence(): Promise<{
  total: number;
  evidence: UrgentEvidence;
}> {
  const now = new Date();
  const groups = (dueAt: Prisma.DateTimeNullableFilter) =>
    prisma.dispute.groupBy({
      by: ["status", "paymentGateway"],
      where: {
        ...OPEN_DISPUTE_WHERE,
        status: { in: ACTIONABLE_OPEN_STATUSES },
        dueAt,
      },
      _count: { _all: true },
    });
  const [overdue, dueSoon] = await Promise.all([
    groups({ lt: now }),
    groups({ gte: now, lte: new Date(now.getTime() + URGENT_WINDOW_MS) }),
  ]);
  const evidence: UrgentEvidence = {
    open: 0,
    deadlinePassed: 0,
    notOpen: 0,
    otherGateway: 0,
  };
  let total = 0;
  // A group's due date stands for its whole bucket: just past for the overdue ones, now for the rest.
  const fold = (rows: typeof overdue, dueAt: Date) => {
    for (const row of rows) {
      const refusal = evidenceRefusal({ ...row, dueAt }, now.getTime());
      evidence[refusal ? EVIDENCE_BUCKET[refusal] : "open"] += row._count._all;
      total += row._count._all;
    }
  };
  fold(overdue, new Date(now.getTime() - 1));
  fold(dueSoon, now);
  return { total, evidence };
}

async function loadDisputePage(params: {
  where: Prisma.DisputeWhereInput;
  status: DisputeStatus | null;
  skip: number;
  limit: number;
  withEmail: boolean;
  /** Set for a fragment search, which scans: the open/closed split count stops here. */
  countCap?: number;
}) {
  const { where, status, skip, limit } = params;
  const select = disputeListSelect(params.withEmail);
  if (status) {
    const isActionableOpen = ACTIONABLE_OPEN_STATUSES.includes(status);
    return prisma.dispute.findMany({
      where,
      skip,
      take: limit,
      orderBy: isActionableOpen
        ? [
            { dueAt: { sort: "asc", nulls: "last" } },
            { createdAt: "desc" },
            { id: "desc" },
          ]
        : [{ createdAt: "desc" }, { id: "desc" }],
      relationLoadStrategy: "join",
      select,
    });
  }

  // AND, not spread: the caller's own status set must survive the split.
  const openWhere: Prisma.DisputeWhereInput = {
    AND: [where, { status: { in: ACTIONABLE_OPEN_STATUSES } }],
  };
  const closedWhere: Prisma.DisputeWhereInput = {
    AND: [where, { status: { notIn: ACTIONABLE_OPEN_STATUSES } }],
  };
  const openCount = await prisma.dispute.count({
    where: openWhere,
    ...(params.countCap ? { take: params.countCap } : {}),
  });
  const openTake = Math.max(0, Math.min(limit, openCount - skip));
  const closedTake = limit - openTake;
  const closedSkip = Math.max(0, skip - openCount);

  const [openDisputes, closedDisputes] = await Promise.all([
    openTake > 0
      ? prisma.dispute.findMany({
          where: openWhere,
          skip,
          take: openTake,
          orderBy: [
            { dueAt: { sort: "asc", nulls: "last" } },
            { createdAt: "desc" },
            { id: "desc" },
          ],
          relationLoadStrategy: "join",
          select,
        })
      : Promise.resolve([]),
    closedTake > 0
      ? prisma.dispute.findMany({
          where: closedWhere,
          skip: closedSkip,
          take: closedTake,
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          relationLoadStrategy: "join",
          select,
        })
      : Promise.resolve([]),
  ]);

  return [...openDisputes, ...closedDisputes];
}

export async function GET(req: NextRequest) {
  try {
    const auth = await requireBackofficeSurface("disputes.read");
    if (auth.error) return auth.error;

    const searchParams = req.nextUrl.searchParams;
    const parsedQuery = adminDisputesQuerySchema.safeParse({
      status: searchParams.get("status") ?? undefined,
      gateway: searchParams.get("gateway") ?? undefined,
      page: searchParams.get("page") ?? undefined,
      limit: searchParams.get("limit") ?? undefined,
    });
    if (!parsedQuery.success) {
      return NextResponse.json(
        {
          error: "Invalid query parameters",
          details: parsedQuery.error.issues,
        },
        { status: 400 },
      );
    }
    const { page, limit } = parsedQuery.data;
    const filter = parsedQuery.data.status ?? null;
    const status = filter === OPEN_DISPUTES_FILTER ? null : filter;
    const gateway = parsedQuery.data.gateway ?? null;
    const search = searchParams.get("search");
    const orgId = searchParams.get("orgId");

    const where: Prisma.DisputeWhereInput = {};

    if (filter === OPEN_DISPUTES_FILTER) {
      where.status = { in: OPEN_DISPUTE_STATUSES };
    } else if (status) {
      where.status = status;
    }

    if (gateway) {
      where.paymentGateway = gateway;
    }

    if (orgId) {
      where.payment = { is: { organizationId: orgId } };
    }

    const skip = (page - 1) * limit;
    const role = z.nativeEnum(PlatformRole).safeParse(auth.session.user.role);
    const withEmail =
      role.success && hasBackofficePermission(role.data, "disputes.manage");

    // A viewer who is not sent payer emails cannot search by them either.
    const found = search ? disputeSearch(search, { email: withEmail }) : null;
    if (found) where.AND = [found.where];

    const [total, urgent, underReviewCount, wonCount, disputes] =
      await Promise.all([
        // A fragment search scans, so its count stops at the cap.
        prisma.dispute.count({
          where,
          ...(found?.partial ? { take: PARTIAL_SEARCH_COUNT_CAP } : {}),
        }),
        urgentByEvidence(),
        prisma.dispute.count({ where: { status: "UNDER_REVIEW" } }),
        prisma.dispute.count({ where: { status: "WON" } }),
        loadDisputePage({
          where,
          status,
          skip,
          limit,
          withEmail,
          countCap: found?.partial ? PARTIAL_SEARCH_COUNT_CAP : undefined,
        }),
      ]);

    return NextResponse.json({
      disputes: disputes.map(({ payment, ...d }): DisputeListItem => ({
        id: d.id,
        disputeId: d.disputeId,
        amountPaise: Number(d.amountPaise),
        currency: SETTLEMENT_CURRENCY,
        status: d.status,
        reason: d.reason,
        paymentGateway: d.paymentGateway,
        dueAt: d.dueAt?.toISOString() ?? null,
        createdAt: d.createdAt.toISOString(),
        payment: payment && {
          id: payment.id,
          paymentIntent: payment.paymentIntent,
          buyer: {
            id: payment.user.id,
            name: payment.user.name,
            email: payment.user.email ?? null,
          },
          booking: bookingRefOf(payment.appointment),
        },
      })),
      total,
      urgentDisputes: urgent.total,
      urgentEvidence: urgent.evidence,
      stats: { underReviewCount, wonCount },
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
