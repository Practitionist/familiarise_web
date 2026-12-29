import * as Sentry from "@sentry/nextjs";
import { NextRequest, NextResponse } from "next/server";
import { revalidateTag } from "next/cache";
import prisma from "@/lib/prisma";
import { hasBackofficePermission } from "@/lib/auth/backoffice-permissions";
import type { PlatformRole } from "@prisma/client";

import { malformedIdResponse } from "@/lib/api/parse";
import { getSession } from "@/lib/auth-server";
import { ANNOUNCEMENTS_TAG } from "@/lib/cache-tags";
import { assertBodySize } from "@/lib/validation/limits";
import {
  END_BEFORE_START_MESSAGE,
  UpdateAnnouncementSchema,
} from "@/schemas/announcements";
import { announcementLogOf } from "@/lib/announcements/announcement-log";
import { endsAfterStart } from "@/lib/announcements/announcement-state";
import { recordOperatorChange } from "@/lib/backoffice/shared-route-log";

interface RouteParams {
  params: Promise<{ id: string }>;
}

interface WindowEdit {
  startDate?: string | null;
  endDate?: string | null;
}

/** announcement_date_order holds on the stored dates merged with the edit: a date the edit leaves out is the stored one. */
function editedWindowEndsAfterStart(
  edit: WindowEdit,
  stored: { startDate: Date | null; endDate: Date | null },
): boolean {
  const { startDate, endDate } = edit;
  if (startDate === undefined && endDate === undefined) return true;
  return endsAfterStart(
    startDate === undefined ? stored.startDate : startDate,
    endDate === undefined ? stored.endDate : endDate,
  );
}

/** The date columns an edit writes: only the ends it names, `null` clearing one. */
function windowColumns({ startDate, endDate }: WindowEdit) {
  return {
    ...(startDate !== undefined && {
      startDate: startDate ? new Date(startDate) : null,
    }),
    ...(endDate !== undefined && {
      endDate: endDate ? new Date(endDate) : null,
    }),
  };
}

/**
 * PATCH /api/announcements/[id]
 * Update an announcement (admin/staff only)
 */
export async function PATCH(request: NextRequest, { params }: RouteParams) {
  try {
    const session = await getSession();

    if (!session?.user?.id) {
      return NextResponse.json(
        { success: false, error: "Unauthorized" },
        { status: 401 },
      );
    }

    // An announcement can ring every user's bell, so BACKOFFICE_PERMISSIONS
    // makes them ADMIN-only. The nav already hid the surface from staff; the
    // route accepted the call regardless.
    if (
      !hasBackofficePermission(
        session.user.role as PlatformRole,
        "announcements.manage",
      )
    ) {
      return NextResponse.json(
        { success: false, error: "Forbidden" },
        { status: 403 },
      );
    }

    const { id } = await params;
    const malformed = malformedIdResponse(id);
    if (malformed) return malformed;
    const tooLarge = assertBodySize(request);
    if (tooLarge) return tooLarge;
    const parsed = UpdateAnnouncementSchema.safeParse(
      await request.json().catch(() => null),
    );
    if (!parsed.success) {
      return NextResponse.json(
        {
          success: false,
          error: "Validation failed",
          details: parsed.error.issues,
        },
        { status: 400 },
      );
    }

    const existingAnnouncement = await prisma.announcement.findUnique({
      where: { id },
    });

    if (!existingAnnouncement) {
      return NextResponse.json(
        { success: false, error: "Announcement not found" },
        { status: 404 },
      );
    }

    const { startDate, endDate, ...fields } = parsed.data;
    if (
      !editedWindowEndsAfterStart({ startDate, endDate }, existingAnnouncement)
    ) {
      return NextResponse.json(
        {
          success: false,
          error: END_BEFORE_START_MESSAGE,
          details: [{ path: ["endDate"], message: END_BEFORE_START_MESSAGE }],
        },
        { status: 400 },
      );
    }
    const announcement = await prisma.$transaction(async (tx) => {
      const updated = await tx.announcement.update({
        where: { id },
        data: { ...fields, ...windowColumns({ startDate, endDate }) },
      });
      await recordOperatorChange(tx, session.user, {
        surface: "announcements.manage",
        action: "announcement.update",
        targetKind: "Announcement",
        targetId: id,
        before: announcementLogOf(existingAnnouncement),
        after: {
          ...announcementLogOf(updated),
          fields: Object.keys(parsed.data),
        },
      });
      return updated;
    });

    // Invalidate the cached banner read so the edit shows immediately.
    revalidateTag(ANNOUNCEMENTS_TAG);

    return NextResponse.json({
      success: true,
      data: announcement,
    });
  } catch (error) {
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "notifications" } },
    );
    console.error("Update announcement error:", error);
    return NextResponse.json(
      { success: false, error: "Failed to update announcement" },
      { status: 500 },
    );
  }
}

/**
 * DELETE /api/announcements/[id]
 * Delete an announcement (admin/staff only)
 */
export async function DELETE(request: NextRequest, { params }: RouteParams) {
  try {
    const session = await getSession();

    if (!session?.user?.id) {
      return NextResponse.json(
        { success: false, error: "Unauthorized" },
        { status: 401 },
      );
    }

    // An announcement can ring every user's bell, so BACKOFFICE_PERMISSIONS
    // makes them ADMIN-only. The nav already hid the surface from staff; the
    // route accepted the call regardless.
    if (
      !hasBackofficePermission(
        session.user.role as PlatformRole,
        "announcements.manage",
      )
    ) {
      return NextResponse.json(
        { success: false, error: "Forbidden" },
        { status: 403 },
      );
    }

    const { id } = await params;
    const malformed = malformedIdResponse(id);
    if (malformed) return malformed;

    const existingAnnouncement = await prisma.announcement.findUnique({
      where: { id },
    });

    if (!existingAnnouncement) {
      return NextResponse.json(
        { success: false, error: "Announcement not found" },
        { status: 404 },
      );
    }

    await prisma.$transaction(async (tx) => {
      const deleted = await tx.announcement.delete({ where: { id } });
      await recordOperatorChange(tx, session.user, {
        surface: "announcements.manage",
        action: "announcement.delete",
        targetKind: "Announcement",
        targetId: id,
        before: announcementLogOf(deleted),
      });
    });

    // Invalidate the cached banner read so the removal shows immediately.
    revalidateTag(ANNOUNCEMENTS_TAG);

    return NextResponse.json({
      success: true,
      message: "Announcement deleted successfully",
    });
  } catch (error) {
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "notifications" } },
    );
    console.error("Delete announcement error:", error);
    return NextResponse.json(
      { success: false, error: "Failed to delete announcement" },
      { status: 500 },
    );
  }
}
