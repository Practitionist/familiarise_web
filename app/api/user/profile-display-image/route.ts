import * as Sentry from "@sentry/nextjs";
import { NextResponse } from "next/server";
import { getSession } from "@/lib/auth-server";
import { removeImage } from "@/lib/storage/image-upload";
import { imageUploadError } from "@/lib/storage/image-upload-access";

/**
 * DELETE /api/user/profile-display-image
 * Removes the caller's display-image object and clears
 * `User.profileDisplayImage`. Only the caller's own image can be removed.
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
      target: "DISPLAY_IMAGE",
      userId: session.user.id,
    });
    if (!removed.ok) return imageUploadError(removed.code, "DISPLAY_IMAGE");

    return NextResponse.json({
      success: true,
      message: removed.removed
        ? "Profile display image deleted successfully"
        : "No profile display image to delete",
    });
  } catch (error) {
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "auth" } },
    );
    return NextResponse.json(
      { success: false, error: "Failed to delete profile display image" },
      { status: 500 },
    );
  }
}
