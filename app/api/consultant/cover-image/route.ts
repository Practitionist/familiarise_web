import { NextResponse } from "next/server";

import prisma from "@/lib/prisma";
import { getSession } from "@/lib/auth-server";
import {
  SessionLookupFailedError,
  sessionLookupFailedResponse,
} from "@/lib/auth/session-lookup-error";
import { reportSentryError } from "@/lib/observability/report";
import { removeImage } from "@/lib/storage/image-upload";
import { imageUploadError } from "@/lib/storage/image-upload-access";

/**
 * DELETE /api/consultant/cover-image
 * Removes the caller's own cover image object and clears
 * `ExpertProfile.coverImagePath`. Uploads go through `/api/uploads/image`.
 */
export async function DELETE() {
  try {
    const session = await getSession();
    if (!session?.user?.id) return imageUploadError("UNAUTHORIZED");
    const userId = session.user.id;
    const profile = await prisma.expertProfile.findFirst({
      where: { userId, deletedAt: null },
      select: { id: true },
    });
    if (!profile) return imageUploadError("FORBIDDEN", "EXPERT_COVER");

    const removed = await removeImage({
      target: "EXPERT_COVER",
      expertProfileId: profile.id,
      userId,
    });
    if (!removed.ok) return imageUploadError(removed.code, "EXPERT_COVER");
    return NextResponse.json(
      { removed: removed.removed },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  } catch (error) {
    if (error instanceof SessionLookupFailedError) {
      return sessionLookupFailedResponse();
    }
    reportSentryError(error, {
      subsystem: "storage",
      op: "cover-image.delete",
    });
    return imageUploadError("SERVER_ERROR");
  }
}
