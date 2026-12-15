import { NextRequest, NextResponse } from "next/server";
import prisma from "lib/prisma";
import { PlatformFeedbackCategory, Prisma } from "@prisma/client";
import { z } from "zod";

import { requireBackofficeSurface } from "@/lib/auth-helpers";
import {
  FEEDBACK_STATES,
  FEEDBACK_STATE_STATUSES,
  feedbackStateOf,
  type FeedbackState,
} from "@/lib/backoffice/feedback-states";
import { readPageParams } from "@/lib/backoffice/list-paging";
import * as Sentry from "@sentry/nextjs";

const staffFeedbacksQuerySchema = z.object({
  state: z.enum(FEEDBACK_STATES).optional(),
  category: z.nativeEnum(PlatformFeedbackCategory).optional(),
  rating: z.coerce.number().int().min(1).max(5).optional(),
  order: z.enum(["asc", "desc"]).default("desc"),
});

const byName = (a: string, b: string) => a.localeCompare(b);

/**
 * GET /api/staff/feedbacks — one page of product feedback in one display state
 * (New, Seen or Done; all three without `?state`), with the count of each state
 * and the categories in use under the same search and rating.
 */
export async function GET(req: NextRequest) {
  try {
    const auth = await requireBackofficeSurface("feedback.manage");
    if (auth.error) return auth.error;

    const { searchParams } = new URL(req.url);
    const parsedQuery = staffFeedbacksQuerySchema.safeParse({
      state: searchParams.get("state") ?? undefined,
      category: searchParams.get("category") ?? undefined,
      rating: searchParams.get("rating") ?? undefined,
      order: searchParams.get("order") ?? undefined,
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
    const { state, category, rating, order } = parsedQuery.data;
    const { page, limit, skip } = readPageParams(searchParams, 20);
    const search = searchParams.get("search");

    // Everything but the state and the category: the tab counts and the category list read this.
    const shared: Prisma.PlatformFeedbackWhereInput = {};
    if (rating) shared.rating = rating;
    if (search) {
      shared.OR = [
        { title: { contains: search, mode: "insensitive" } },
        { description: { contains: search, mode: "insensitive" } },
        { user: { name: { contains: search, mode: "insensitive" } } },
        { user: { email: { contains: search, mode: "insensitive" } } },
      ];
    }
    const where: Prisma.PlatformFeedbackWhereInput = { ...shared };
    if (category) where.category = category;
    if (state) where.status = { in: [...FEEDBACK_STATE_STATUSES[state]] };

    const [feedbacks, groups] = await Promise.all([
      prisma.platformFeedback.findMany({
        relationLoadStrategy: "join",
        where,
        include: {
          user: {
            select: {
              id: true,
              name: true,
              email: true,
              image: true,
              role: true,
            },
          },
        },
        // By submission date; the id breaks a tie so a page never repeats a row.
        orderBy: [{ createdAt: order }, { id: "asc" }],
        skip,
        take: limit,
      }),
      prisma.platformFeedback.groupBy({
        by: ["status", "category"],
        where: shared,
        _count: { _all: true },
      }),
    ]);

    const counts: Record<FeedbackState, number> = { new: 0, seen: 0, done: 0 };
    const categories = new Set<PlatformFeedbackCategory>();
    for (const group of groups) {
      categories.add(group.category);
      if (!category || group.category === category) {
        counts[feedbackStateOf(group.status)] += group._count._all;
      }
    }
    const total = state
      ? counts[state]
      : counts.new + counts.seen + counts.done;

    return NextResponse.json({
      feedbacks,
      counts,
      categories: [...categories].sort(byName),
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (error) {
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "staff" } },
    );
    console.error("Error fetching feedbacks:", error);
    return NextResponse.json(
      { error: "Failed to fetch feedbacks" },
      { status: 500 },
    );
  }
}
