import * as Sentry from "@sentry/nextjs";
import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import {
  ANNOUNCEMENT_STATES,
  announcementStateWhere,
} from "@/lib/announcements/announcement-state";
import prisma from "@/lib/prisma";
import { requireBackofficeSurface } from "@/lib/auth-helpers";
import { readPageParams } from "@/lib/backoffice/list-paging";
import type { AnnouncementPageInput } from "@/lib/backoffice/people-list-schemas";

const stateParam = z.enum(ANNOUNCEMENT_STATES).nullable();

/**
 * GET /api/announcements/manage[?state=live|scheduled|draft|ended]
 * One page of announcements, newest first, for the admin page; without `state`,
 * every announcement. The public GET returns only live ones, so an inactive or
 * expired row could never be edited there.
 */
export async function GET(req: NextRequest) {
  const auth = await requireBackofficeSurface("announcements.manage");
  if (auth.error) return auth.error;
  const state = stateParam.safeParse(req.nextUrl.searchParams.get("state"));
  if (!state.success) {
    return NextResponse.json(
      { success: false, error: "Invalid query parameters" },
      { status: 400 },
    );
  }
  const { page, limit, skip } = readPageParams(req.nextUrl.searchParams, 20);
  const filter = state.data
    ? { where: announcementStateWhere(state.data, new Date()) }
    : {};
  try {
    const [announcements, total] = await Promise.all([
      prisma.announcement.findMany({
        ...filter,
        // The id breaks a tie so a page never repeats a row.
        orderBy: [{ createdAt: "desc" }, { id: "asc" }],
        skip,
        take: limit,
      }),
      state.data
        ? prisma.announcement.count(filter)
        : prisma.announcement.count(),
    ]);
    const body: AnnouncementPageInput = {
      success: true,
      data: announcements,
      total,
      page,
      limit,
    };
    return NextResponse.json(body, {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error) {
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "notifications" } },
    );
    return NextResponse.json(
      { success: false, error: "Failed to fetch announcements" },
      { status: 500 },
    );
  }
}
