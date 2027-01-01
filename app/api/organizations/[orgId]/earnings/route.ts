/**
 * GET /api/organizations/[orgId]/earnings
 *
 * Lists `OrganizationEarnings` rows for a hosting org, optionally filtered
 * by status and time window. Earnings are the per-payment 3-way split
 * artifact (platform / org / expert shares) and carry the rate-card
 * snapshot that was applied. Unlike payouts (which aggregate earnings),
 * each earnings row is immutable once written — the rate snapshot fields
 * ensure a later RateCard bump cannot retroactively rewrite settlement.
 *
 * Each row names what was booked and the expert who gave it, never the buyer.
 *
 * Query params:
 *   status=PENDING|HELD|READY|BATCHED|PAID|REFUNDED|PENDING_TRUST
 *                                              optional single status filter
 *   from=ISO-8601                              createdAt >= from
 *   to=ISO-8601                                createdAt <  to
 *   payoutId=...                               rows rolled into a given payout
 *   limit=1..200                               default 50
 *   page=1..                                   1-based page of `limit` rows
 *   cursor=...                                 opaque cursor (last row id)
 */

import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import prisma from "@/lib/prisma";
import { requireOrgAccess } from "@/lib/auth-helpers";
import { BOOKING_TITLE_SELECT, bookingTitleOf } from "@/lib/data/booking-title";
import { sumPaise } from "@/lib/payments/utils/money";
import { isHostOrgsEnabled } from "@/lib/enterprise/feature-flag";
import {
  withAmountCurrency,
  withSettlementCurrency,
} from "@/lib/payments/settlement-currency";
import { isPracticePayment, realPaymentWhere } from "@/lib/payments/go-live";

const EarningStatusSchema = z.enum([
  "PENDING",
  "HELD",
  "READY",
  "BATCHED", // #837 — batched, cash not yet disbursed; filterable + distinct from PAID
  "PAID",
  "REFUNDED",
  "PENDING_TRUST",
]);

const QuerySchema = z.object({
  status: EarningStatusSchema.optional(),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
  payoutId: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  page: z.coerce.number().int().min(1).default(1),
  cursor: z.string().uuid().optional(),
});

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ orgId: string }> },
) {
  const { orgId } = await params;
  // #1527 decision 1 — payouts.read (MANAGER no longer reads Payouts; the
  // MANAGER rank floor also admitted BILLING_ADMIN by accident of rank).
  const access = await requireOrgAccess(orgId, {
    readOnly: true,
    permission: "payouts.read",
  });
  if (access.error) return access.error;

  // Honesty gate: an org's canHost column can be true from when the flag was
  // on, but with ENABLE_HOST_ORGS off resolveOrgSplit returns null so NO new
  // OrganizationEarnings accrue — surfacing a split dashboard would lie.
  if (!isHostOrgsEnabled() || !access.org.canHost) {
    return NextResponse.json(
      { error: "Organization does not host — no earnings to list" },
      { status: 404 },
    );
  }

  const url = new URL(req.url);
  const parsedQuery = QuerySchema.safeParse(
    Object.fromEntries(url.searchParams.entries()),
  );
  if (!parsedQuery.success) {
    return NextResponse.json(
      { error: "Invalid query", detail: parsedQuery.error.flatten() },
      { status: 400 },
    );
  }
  const q = parsedQuery.data;

  const where = {
    organizationId: orgId,
    ...(q.status && { status: q.status }),
    ...(q.payoutId !== undefined && { orgPayoutId: q.payoutId }),
    ...(q.from || q.to
      ? {
          createdAt: {
            ...(q.from && { gte: q.from }),
            ...(q.to && { lt: q.to }),
          },
        }
      : {}),
  };

  const [earnings, total, aggregates] = await Promise.all([
    prisma.organizationEarnings.findMany({
      relationLoadStrategy: "join",
      where,
      // The id settles rows written in the same moment, so no page repeats one.
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: q.limit + 1,
      ...(q.cursor
        ? { cursor: { id: q.cursor }, skip: 1 }
        : { skip: (q.page - 1) * q.limit }),
      include: {
        payment: {
          select: {
            id: true,
            amountPaise: true,
            originalAmountPaise: true,
            paymentStatus: true,
            appointmentId: true,
            createdAt: true,
            capturedAt: true,
            appointment: { select: BOOKING_TITLE_SELECT },
            digitalProductPurchase: {
              select: { product: { select: { title: true } } },
            },
          },
        },
        expertProfile: { select: { user: { select: { name: true } } } },
        orgPayout: {
          select: { id: true, status: true, processedAt: true },
        },
      },
    }),
    prisma.organizationEarnings.count({ where }),
    prisma.organizationEarnings.groupBy({
      by: ["status"],
      // Practice money from before the go-live moment is never owed, so the totals leave it out.
      where: { organizationId: orgId, payment: realPaymentWhere() },
      _sum: {
        orgSharePaise: true,
        platformFeePaise: true,
        expertSharePaise: true,
        refundedAmountPaise: true,
      },
      _count: { _all: true },
    }),
  ]);

  const hasMore = earnings.length > q.limit;
  const rows = hasMore ? earnings.slice(0, q.limit) : earnings;
  const nextCursor = hasMore ? (rows[rows.length - 1]?.id ?? null) : null;

  return NextResponse.json(
    withAmountCurrency({
      data: rows.map(({ expertProfile, payment, ...e }) => {
        const { appointment, digitalProductPurchase, capturedAt, ...paid } =
          payment;
        return {
          ...withSettlementCurrency(e),
          payment: withSettlementCurrency(paid),
          title: appointment
            ? bookingTitleOf(appointment)
            : (digitalProductPurchase?.product.title ?? null),
          expertName: expertProfile?.user.name ?? null,
          /** Paid before the go-live moment: listed, never paid out. */
          practice: isPracticePayment({
            capturedAt,
            createdAt: paid.createdAt,
          }),
        };
      }),
      pagination: { hasMore, nextCursor, limit: q.limit, page: q.page, total },
      aggregates: aggregates.map((g) => ({
        status: g.status,
        count: g._count._all,
        orgSharePaise: sumPaise(g._sum.orgSharePaise),
        platformFeePaise: sumPaise(g._sum.platformFeePaise),
        expertSharePaise: sumPaise(g._sum.expertSharePaise),
        refundedAmountPaise: sumPaise(g._sum.refundedAmountPaise),
      })),
    }),
  );
}
