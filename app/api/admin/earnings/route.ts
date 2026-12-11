/**
 * Admin Earnings API
 * Expert earnings, filtered by status, expert and payment.
 */

import * as Sentry from "@sentry/nextjs";
import { NextRequest, NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { consultantPublicScalars } from "@/lib/data/consultant-public";
import { EarningStatus, type Prisma } from "@prisma/client";
import { z } from "zod";
import { requireBackofficeSurface } from "@/lib/auth-helpers";
import { readOffsetParams } from "@/lib/backoffice/list-paging";
import { BOOKING_TITLE_SELECT, bookingRefOf } from "@/lib/data/booking-title";
import { searchId, searchUserId } from "@/schemas/common/id";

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
    const id = searchUserId(userId);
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
function paymentWhere(term: string): Prisma.ExpertEarningsWhereInput {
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
          // hand them the consultant's panNumber and ibanOrAccount.
          expertProfile: {
            select: {
              ...consultantPublicScalars,
              user: { select: { name: true, email: true } },
            },
          },
          payment: {
            select: {
              id: true,
              amountPaise: true,
              currency: true,
              user: { select: { id: true, name: true, email: true } },
              appointment: { select: BOOKING_TITLE_SELECT },
            },
          },
          payout: {
            select: {
              id: true,
              status: true,
            },
          },
        },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: limit,
        skip: offset,
      }),
      prisma.expertEarnings.count({ where }),
      readFilteredExpert(expert),
    ]);
    // Field by field, so the body is what the Earnings tab reads whatever the row carries.
    const earnings = rows.map((r) => ({
      id: r.id,
      paymentId: r.paymentId,
      expertProfileId: r.expertProfileId,
      expertSharePaise: r.expertSharePaise,
      status: r.status,
      holdUntil: r.holdUntil,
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

    return NextResponse.json(
      {
        earnings,
        pagination: {
          total,
          limit,
          offset,
          hasMore: offset + limit < total,
        },
        expert: filteredExpert,
      },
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
