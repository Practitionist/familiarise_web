/**
 * Cancellation Analytics API
 * Back-office cancellation insights, gated on `analytics.read`.
 */

import * as Sentry from "@sentry/nextjs";
import { NextRequest, NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { CancellationReason } from "@prisma/client";
import { sumPaise } from "@/lib/payments/utils/money";

import { requireBackofficeSurface } from "@/lib/auth-helpers";
import {
  SETTLEMENT_CURRENCY,
  withSettlementCurrency,
} from "@/lib/payments/settlement-currency";

/**
 * GET /api/admin/analytics/cancellations
 * Returns aggregated cancellation data
 */
export async function GET(req: NextRequest) {
  try {
    const auth = await requireBackofficeSurface("analytics.read");
    if (auth.error) return auth.error;

    // Parse query parameters
    const { searchParams } = new URL(req.url);
    const startDateParam = searchParams.get("startDate");
    const endDateParam = searchParams.get("endDate");

    // Default to last 90 days if no dates provided
    const endDate = endDateParam ? new Date(endDateParam) : new Date();
    const startDate = startDateParam
      ? new Date(startDateParam)
      : new Date(endDate.getTime() - 90 * 24 * 60 * 60 * 1000);

    // Get cancelled consultations with reasons
    const cancelledConsultations = await prisma.consultation.findMany({
      where: {
        status: "CANCELLED",
        cancelledAt: {
          gte: startDate,
          lte: endDate,
        },
      },
      select: {
        id: true,
        cancellationReason: true,
        cancelledAt: true,
        cancelledById: true,
        createdAt: true,
        consultationPlan: {
          select: {
            pricePaise: true,
          },
        },
      },
    });

    // Get cancelled mentorships with reasons
    const cancelledMentorships = await prisma.mentorship.findMany({
      where: {
        status: "CANCELLED",
        cancelledAt: {
          gte: startDate,
          lte: endDate,
        },
      },
      select: {
        id: true,
        cancellationReason: true,
        cancelledAt: true,
        cancelledById: true,
        createdAt: true,
        mentorshipPlan: {
          select: {
            pricePaise: true,
          },
        },
      },
    });

    // Combine all cancellations
    const allCancellations = [
      ...cancelledConsultations.map((c) => ({
        ...c,
        type: "CONSULTATION" as const,
        pricePaise: c.consultationPlan.pricePaise,
        currency: SETTLEMENT_CURRENCY,
      })),
      ...cancelledMentorships.map((s) => ({
        ...s,
        type: "MENTORSHIP" as const,
        pricePaise: s.mentorshipPlan.pricePaise,
        currency: SETTLEMENT_CURRENCY,
      })),
    ];

    // Calculate totals
    const totalCancellations = allCancellations.length;

    // Get total bookings in period for cancellation rate
    const [totalConsultations, totalMentorships] = await Promise.all([
      prisma.consultation.count({
        where: {
          createdAt: {
            gte: startDate,
            lte: endDate,
          },
        },
      }),
      prisma.mentorship.count({
        where: {
          createdAt: {
            gte: startDate,
            lte: endDate,
          },
        },
      }),
    ]);

    const totalBookings = totalConsultations + totalMentorships;
    const cancellationRate =
      totalBookings > 0
        ? ((totalCancellations / totalBookings) * 100).toFixed(1)
        : "0";

    // Count by reason
    const reasonCounts: Record<string, number> = {};
    for (const cancellation of allCancellations) {
      const reason = cancellation.cancellationReason || "NOT_SPECIFIED";
      reasonCounts[reason] = (reasonCounts[reason] || 0) + 1;
    }

    const byReason = Object.entries(reasonCounts)
      .map(([reason, count]) => ({
        reason,
        count,
        percentage:
          totalCancellations > 0
            ? ((count / totalCancellations) * 100).toFixed(1)
            : "0",
      }))
      .sort((a, b) => b.count - a.count);

    // Count by type
    const byType = {
      CONSULTATION: allCancellations.filter((c) => c.type === "CONSULTATION")
        .length,
      MENTORSHIP: allCancellations.filter((c) => c.type === "MENTORSHIP")
        .length,
    };

    // Group by month
    const byMonth: Record<string, number> = {};
    for (const cancellation of allCancellations) {
      if (cancellation.cancelledAt) {
        const month = new Date(cancellation.cancelledAt)
          .toISOString()
          .slice(0, 7);
        byMonth[month] = (byMonth[month] || 0) + 1;
      }
    }

    const monthlyTrend = Object.entries(byMonth)
      .map(([month, count]) => ({ month, count }))
      .sort((a, b) => a.month.localeCompare(b.month));

    // Calculate potential refund amount (sum of cancelled booking values)
    const potentialRefundAmount = allCancellations.reduce(
      (sum, c) => sum + (c.pricePaise || 0),
      0,
    );

    // Get actual refunds in period
    const refunds = await prisma.refund.aggregate({
      where: {
        createdAt: {
          gte: startDate,
          lte: endDate,
        },
        status: "SUCCEEDED",
      },
      _sum: {
        amountPaise: true,
      },
      _count: true,
    });

    // Recent cancellations - single loop for both 7 and 30 day counts
    const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);

    let last7Days = 0;
    let last30Days = 0;

    for (const c of allCancellations) {
      if (c.cancelledAt) {
        const cancelDate = new Date(c.cancelledAt);
        if (cancelDate >= thirtyDaysAgo) {
          last30Days++;
          if (cancelDate >= sevenDaysAgo) {
            last7Days++;
          }
        }
      }
    }

    return NextResponse.json({
      summary: withSettlementCurrency({
        totalCancellations,
        cancellationRate: `${cancellationRate}%`,
        totalBookingsInPeriod: totalBookings,
        potentialRefundAmount,
        actualRefundedAmount: sumPaise(refunds._sum?.amountPaise),
        refundCount: refunds._count,
      }),
      byReason,
      byType,
      monthlyTrend,
      recentTrend: {
        last7Days,
        last30Days,
        total: totalCancellations,
      },
      period: {
        startDate: startDate.toISOString(),
        endDate: endDate.toISOString(),
      },
      // Include available reasons for UI dropdown
      availableReasons: Object.values(CancellationReason),
    });
  } catch (error) {
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "admin" } },
    );
    console.error("Error fetching cancellation analytics:", error);
    return NextResponse.json(
      { error: "Failed to fetch cancellation analytics" },
      { status: 500 },
    );
  }
}
