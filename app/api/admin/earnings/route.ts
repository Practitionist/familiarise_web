/**
 * Admin Earnings API
 * View all consultant earnings
 */

import * as Sentry from "@sentry/nextjs";
import { NextRequest, NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { consultantPublicScalars } from "@/lib/data/consultant-public";
import { EarningStatus } from "@prisma/client";
import { z } from "zod";
import { requireBackofficeSurface } from "@/lib/auth-helpers";
import { readOffsetParams } from "@/lib/backoffice/list-paging";
import { BOOKING_TITLE_SELECT, bookingRefOf } from "@/lib/data/booking-title";

/**
 * GET /api/admin/earnings
 * Get all earnings with optional status filter
 */
export async function GET(req: NextRequest) {
  try {
    const auth = await requireBackofficeSurface("payouts.read");
    if (auth.error) return auth.error;

    // Parse query parameters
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

    // #1771 K-3 — the Earnings tab filters by consultant and payment too.
    const consultantProfileId = searchParams.get("expertProfileId");
    const paymentId = searchParams.get("paymentId");
    const where = {
      ...(status ? { status } : {}),
      ...(consultantProfileId ? { expertProfileId: consultantProfileId } : {}),
      ...(paymentId ? { paymentId } : {}),
    };

    // Get earnings
    const [rows, total] = await Promise.all([
      prisma.expertEarnings.findMany({
        relationLoadStrategy: "join",
        where,
        include: {
          // An allowlist: STAFF hold `payouts.read`, so a bare `include:` would
          // hand them the consultant's statutory fields (udyamNumber, MSME status).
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
    ]);
    // Field by field, so the body is what the Earnings tab reads whatever the row carries.
    const earnings = rows.map((r) => ({
      id: r.id,
      paymentId: r.paymentId,
      expertProfileId: r.expertProfileId,
      consultantSharePaise: r.consultantSharePaise,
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
