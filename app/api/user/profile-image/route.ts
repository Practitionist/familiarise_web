import * as Sentry from "@sentry/nextjs";
import { NextResponse } from "next/server";
import { getSession } from "@/lib/auth-server";
import { removeImage } from "@/lib/storage/image-upload";
import { imageUploadError } from "@/lib/storage/image-upload-access";

/**
 * DELETE /api/user/profile-image
 * Removes the caller's avatar object and clears `User.image`. Uploads go
 * through `/api/uploads/image/upload-url` and `/commit`.
 */
export async function DELETE() {
  try {
    const session = await getSession();
    if (!session?.user?.id) {
      return NextResponse.json(
        { success: false, error: "Unauthorized" },
        { status: 401 },
      );
    }

    const removed = await removeImage({
      target: "AVATAR",
      userId: session.user.id,
    });
    if (!removed.ok) return imageUploadError(removed.code, "AVATAR");

    return NextResponse.json({
      success: true,
      message: removed.removed
        ? "Profile image deleted successfully"
        : "No profile image to delete",
    });
  } catch (error) {
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "auth" } },
    );
    return NextResponse.json(
      { success: false, error: "Failed to delete profile image" },
      { status: 500 },
    );
  }
}
