/**
 * GET /api/admin/org-payouts — organisation payouts for the money console,
 * newest first, filtered by status and org; staff read it too (`payouts.read`).
 * Who created and approved each row is one batched user read per page, and a
 * payout waiting for us says why (`orgPayoutPlatformReview`).
 */

import type { Prisma } from "@prisma/client";
import { NextRequest, NextResponse } from "next/server";

import { orgWentToEarlierAccount } from "@/lib/dashboard/payout-failure-words";
import { orgPayoutsWithMoneyWaiting } from "@/lib/data/org-payouts";
import prisma from "@/lib/prisma";
import { requireBackofficeSurface } from "@/lib/auth-helpers";
import { parseRequestBody } from "@/lib/api/parse";
import { reportSentryError } from "@/lib/observability/report";
import { recentOrgPayoutPaise } from "@/lib/payments/payouts/org-payout-approvals";
import { orgPayoutPlatformReview } from "@/lib/payments/payouts/payout-requirements";
import { PARKED_PAYOUT_WHERE } from "@/lib/payments/payouts/shared-lifecycle";
import { isId, searchId } from "@/schemas/common/id";
import { adminOrgPayoutsQuerySchema } from "@/schemas/payouts";
import {
  withSettlementCurrency,
  withAmountCurrency,
} from "@/lib/payments/settlement-currency";

/** The payouts `approveOrgPayout` takes. */
const WAITING_FOR_US_WHERE = {
  status: "PENDING",
  platformApprovalRequiredAt: { not: null },
} satisfies Prisma.OrganizationPayoutWhereInput;

/** A payout that paid nobody: its shares went back. */
const CAME_TO_NOTHING: ReadonlySet<string> = new Set([
  "FAILED",
  "CANCELLED",
  "REVERSED",
]);

export async function GET(req: NextRequest) {
  try {
    const auth = await requireBackofficeSurface("payouts.read");
    if (auth.error) return auth.error;

    const { searchParams } = new URL(req.url);
    const { data: query, error } = parseRequestBody(
      adminOrgPayoutsQuerySchema,
      {
        status: searchParams.get("status"),
        orgId: searchParams.get("orgId"),
        waitingFor: searchParams.get("waitingFor"),
        needsReconciliation: searchParams.get("needsReconciliation"),
        limit: searchParams.get("limit") ?? undefined,
        offset: searchParams.get("offset") ?? undefined,
      },
      "Invalid query parameters",
    );
    if (error) return error;

    // An id that is not id-shaped names no organisation.
    const orgId = query.orgId ? searchId(query.orgId.trim()) : undefined;
    const where: Prisma.OrganizationPayoutWhereInput = {
      ...(query.status ? { status: query.status } : {}),
      ...(orgId ? { organizationId: orgId } : {}),
      ...(orgId === null ? { id: { in: [] } } : {}),
      // Joined, so that neither replaces a status the request names.
      AND: [
        query.waitingFor ? WAITING_FOR_US_WHERE : {},
        query.needsReconciliation ? PARKED_PAYOUT_WHERE : {},
      ],
    };
    const [rows, total, organization] = await Promise.all([
      prisma.organizationPayout.findMany({
        relationLoadStrategy: "join",
        where,
        select: {
          id: true,
          organizationId: true,
          organization: {
            select: {
              name: true,
              slug: true,
              payoutAccount: {
                select: {
                  payoutsAllowedFromAt: true,
                  payoutsFrozenAt: true,
                  razorpayFundAccountId: true,
                },
              },
            },
          },
          amountPaise: true,
          netPayoutPaise: true,
          tdsAmountPaise: true,
          status: true,
          periodStart: true,
          periodEnd: true,
          createdAt: true,
          createdBy: true,
          orgApprovedBy: true,
          approvedBy: true,
          approvedAt: true,
          platformApprovalRequiredAt: true,
          platformHeldAt: true,
          failureReason: true,
          mustPayByAt: true,
          needsReconciliationAt: true,
          sendStartedAt: true,
          gatewayStatus: true,
          gatewayUtr: true,
          sentFundAccountId: true,
        },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: query.limit,
        skip: query.offset,
      }),
      prisma.organizationPayout.count({ where }),
      // Who the filter names, for the page to show beside the list.
      orgId
        ? prisma.organization.findUnique({
            where: { id: orgId },
            select: { id: true, name: true },
          })
        : null,
    ]);
    const userIds = [
      ...new Set(
        rows.flatMap((r) => [r.createdBy, r.orgApprovedBy, r.approvedBy]),
      ),
    ]
      // A payout the cron drafted names a label, not a user.
      .filter((id): id is string => id !== null && isId(id));
    const users = userIds.length
      ? await prisma.user.findMany({
          where: { id: { in: userIds } },
          select: { id: true, name: true, email: true },
        })
      : [];
    const byId = new Map(users.map((u) => [u.id, u]));
    // A removed user keeps their id, so the row still says who it was.
    const person = (id: string | null) =>
      id ? (byId.get(id) ?? { id, name: null, email: null }) : null;
    // Why ours is needed too, for the payouts the organisation has already approved.
    const review = new Map(
      await Promise.all(
        rows
          .filter((r) => r.status === "PENDING" && r.platformApprovalRequiredAt)
          .map(
            async (r) =>
              [
                r.id,
                orgPayoutPlatformReview(
                  r,
                  r.organization.payoutAccount,
                  await recentOrgPayoutPaise(prisma, r),
                ),
              ] as const,
          ),
      ),
    );
    const waiting = await orgPayoutsWithMoneyWaiting(
      prisma,
      rows.filter((r) => CAME_TO_NOTHING.has(r.status)).map((r) => r.id),
    );
    const payouts = rows.map(({ sentFundAccountId, ...r }) => ({
      ...withSettlementCurrency(r),
      earlierAccount: orgWentToEarlierAccount(
        sentFundAccountId,
        r.organization.payoutAccount,
      ),
      moneyWaiting: waiting.has(r.id),
      organization: { name: r.organization.name, slug: r.organization.slug },
      platformReview: review.get(r.id) ?? null,
      createdByUser: person(r.createdBy),
      orgApprovedByUser: person(r.orgApprovedBy),
      approvedByUser: person(r.approvedBy),
    }));

    return NextResponse.json(
      withAmountCurrency({
        payouts,
        pagination: {
          total,
          limit: query.limit,
          offset: query.offset,
          hasMore: query.offset + query.limit < total,
        },
        organization,
      }),
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (err) {
    reportSentryError(err, { subsystem: "admin", op: "org-payouts.list" });
    return NextResponse.json(
      { error: "Failed to fetch organisation payouts" },
      { status: 500 },
    );
  }
}
