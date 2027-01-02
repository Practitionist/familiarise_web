/**
 * Admin Earnings API
 * Expert earnings, filtered by status, expert and payment.
 */

import * as Sentry from "@sentry/nextjs";
import { NextRequest, NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { expertPublicScalars } from "@/lib/data/expert-public";
import {
  EarningStatus,
  type EarningsHoldReason,
  type Prisma,
} from "@prisma/client";
import { z } from "zod";
import { requireBackofficeSurface } from "@/lib/auth-helpers";
import { hasBackofficePermission } from "@/lib/auth/backoffice-permissions";
import { sessionRole } from "@/lib/auth/session-role";
import { readOffsetParams } from "@/lib/backoffice/list-paging";
import { normaliseLookupQuery } from "@/lib/backoffice/lookup-query";
import { logPaymentView, paymentViewOf } from "@/lib/backoffice/payment-views";
import { BOOKING_TITLE_SELECT, bookingRefOf } from "@/lib/data/booking-title";
import { searchId } from "@/schemas/common/id";
import { withAmountCurrency } from "@/lib/payments/settlement-currency";

/** A filter no row passes: a term that is not id-shaped names no row. */
const NOTHING = { id: { in: [] } } satisfies Prisma.ExpertEarningsWhereInput;

/** One expert, named by the profile's own id or by its owner's user id. */
type ExpertFilter = { id: string } | { userId: string };

/** The expert the query names: undefined for no filter, null for an id that is not id-shaped. */
function expertFilterOf(
  searchParams: URLSearchParams,
): ExpertFilter | null | undefined {
  const profileId = searchParams.get("expertProfileId")?.trim();
  if (profileId) {
    const id = searchId(profileId);
    return id ? { id } : null;
  }
  const userId = searchParams.get("expertUserId")?.trim();
  if (userId) {
    const id = searchId(userId);
    return id ? { userId: id } : null;
  }
  return undefined;
}

function expertEarningsWhere(
  expert: ExpertFilter | null | undefined,
): Prisma.ExpertEarningsWhereInput {
  if (expert === undefined) return {};
  if (expert === null) return NOTHING;
  return "id" in expert
    ? { expertProfileId: expert.id }
    : { expertProfile: { userId: expert.userId } };
}

/** `pay_…` and `order_…` are the gateway's ids; anything else is the payment's own id. */
function paymentWhere(typed: string): Prisma.ExpertEarningsWhereInput {
  const term = normaliseLookupQuery(typed);
  if (term.startsWith("pay_")) return { payment: { gatewayPaymentId: term } };
  if (term.startsWith("order_")) return { payment: { paymentIntent: term } };
  const id = searchId(term);
  return id ? { paymentId: id } : NOTHING;
}

/** Who the expert filter names, for the page to show beside the list. */
async function readFilteredExpert(expert: ExpertFilter | null | undefined) {
  if (!expert) return null;
  const profile = await prisma.expertProfile.findUnique({
    where: expert,
    select: {
      userId: true,
      user: { select: { name: true, email: true } },
    },
  });
  return (
    profile && {
      id: profile.userId,
      name: profile.user.name,
      email: profile.user.email,
    }
  );
}

/** The support cases behind a page's case holds, by case id. */
async function casesHolding(
  holds: { reason: EarningsHoldReason; sourceRef: string }[],
) {
  const ids = holds
    .filter((h) => h.reason === "SUPPORT_CASE")
    .map((h) => searchId(h.sourceRef))
    .filter((id): id is string => id !== null);
  const rows = ids.length
    ? await prisma.supportCase.findMany({
        where: { id: { in: ids } },
        select: { id: true, referenceNumber: true },
      })
    : [];
  return new Map(rows.map((row) => [row.id, row]));
}

/**
 * GET /api/admin/earnings
 * `expertProfileId` or `expertUserId` names one expert; `paymentId` one payment.
 */
export async function GET(req: NextRequest) {
  try {
    const auth = await requireBackofficeSurface("payouts.read");
    if (auth.error) return auth.error;

    const { searchParams } = new URL(req.url);
    // An unknown status is a 400, as on the other money lists.
    const statusParam = z
      .nativeEnum(EarningStatus)
      .optional()
      .safeParse(searchParams.get("status") || undefined);
    if (!statusParam.success) {
      return NextResponse.json(
        { error: "Invalid query parameters", code: "INVALID_QUERY" },
        { status: 400 },
      );
    }
    const status = statusParam.data ?? null;
    const { limit, offset } = readOffsetParams(searchParams);

    const expert = expertFilterOf(searchParams);
    const paymentId = searchParams.get("paymentId")?.trim();
    const where: Prisma.ExpertEarningsWhereInput = {
      ...(status ? { status } : {}),
      ...expertEarningsWhere(expert),
      ...(paymentId ? { AND: [paymentWhere(paymentId)] } : {}),
    };

    const [rows, total, filteredExpert] = await Promise.all([
      prisma.expertEarnings.findMany({
        relationLoadStrategy: "join",
        where,
        include: {
          // An allowlist: STAFF hold `payouts.read`, so a bare `include:` would
          // hand them the expert's statutory fields (udyamNumber, MSME status).
          expertProfile: {
            select: {
              ...expertPublicScalars,
              user: { select: { name: true, email: true } },
            },
          },
          payment: {
            select: {
              id: true,
              amountPaise: true,
              user: { select: { id: true, name: true, email: true } },
              appointment: { select: BOOKING_TITLE_SELECT },
            },
          },
          holds: {
            where: { releasedAt: null },
            select: {
              reason: true,
              placedAt: true,
              note: true,
              sourceRef: true,
            },
            orderBy: [{ placedAt: "asc" }, { id: "asc" }],
          },
        },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: limit,
        skip: offset,
      }),
      prisma.expertEarnings.count({ where }),
      readFilteredExpert(expert),
    ]);
    const decides = hasBackofficePermission(
      sessionRole(auth.session.user.role),
      "payouts.manage",
    );
    const cases = await casesHolding(rows.flatMap((r) => r.holds));
    // Field by field, so the body is what the Earnings tab reads whatever the row carries.
    const earnings = rows.map((r) => ({
      id: r.id,
      paymentId: r.paymentId,
      expertProfileId: r.expertProfileId,
      expertSharePaise: r.expertSharePaise,
      status: r.status,
      holdUntilAt: r.holdUntilAt,
      holds: r.holds.map((hold) => ({
        reason: hold.reason,
        placedAt: hold.placedAt,
        note: decides ? hold.note : null,
        supportCase:
          hold.reason === "SUPPORT_CASE"
            ? (cases.get(hold.sourceRef) ?? null)
            : null,
      })),
      expertProfile: {
        userId: r.expertProfile.userId,
        user: {
          name: r.expertProfile.user.name,
          email: r.expertProfile.user.email,
        },
      },
      payment: {
        id: r.payment.id,
        buyer: {
          id: r.payment.user.id,
          name: r.payment.user.name,
          email: r.payment.user.email,
        },
        booking: bookingRefOf(r.payment.appointment),
      },
    }));

    // A filter that leaves one expert's earnings opens that expert's; a list of several people's does not.
    const experts = new Set(rows.map((r) => r.expertProfile.userId));
    if ((expert || paymentId) && experts.size === 1) {
      logPaymentView({
        ...paymentViewOf(req.headers),
        actorUserId: auth.session.user.id,
        screen: "earnings",
        customerUserIds: [...experts],
      });
    }
    return NextResponse.json(
      withAmountCurrency({
        earnings,
        pagination: {
          total,
          limit,
          offset,
          hasMore: offset + limit < total,
        },
        expert: filteredExpert,
      }),
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "admin" } },
    );
    console.error("Error fetching earnings:", error);
    return NextResponse.json(
      { error: "Failed to fetch earnings" },
      { status: 500 },
    );
  }
}
