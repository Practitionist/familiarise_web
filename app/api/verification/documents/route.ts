import { NextRequest, NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { deleteFromSupabase } from "@/lib/supabase";
import { getSession } from "@/lib/auth-server";
import * as Sentry from "@sentry/nextjs";

/**
 * DELETE /api/verification/documents?id=...
 * The owner removes an unlinked upload, or a document on a request that is
 * still open (PENDING / NEEDS_INFO). Decided documents stay for the record.
 */
export async function DELETE(request: NextRequest) {
  try {
    const session = await getSession();

    if (!session?.user?.id) {
      return NextResponse.json(
        { success: false, error: "Unauthorized" },
        { status: 401 },
      );
    }

    const { searchParams } = new URL(request.url);
    const documentId = searchParams.get("id");

    if (!documentId) {
      return NextResponse.json(
        { success: false, error: "Document ID required" },
        { status: 400 },
      );
    }

    const document = await prisma.profileVerificationDocument.findUnique({
      where: { id: documentId },
      select: {
        id: true,
        storagePath: true,
        uploadedByUserId: true,
        verification: {
          select: {
            status: true,
            consultantProfile: { select: { userId: true } },
          },
        },
      },
    });

    if (!document) {
      return NextResponse.json(
        { success: false, error: "Document not found" },
        { status: 404 },
      );
    }

    // Owner = uploader; a legacy row with no uploader falls back to the
    // profile that owns its request.
    const ownerUserId =
      document.uploadedByUserId ??
      document.verification?.consultantProfile.userId ??
      null;
    if (ownerUserId !== session.user.id) {
      return NextResponse.json(
        { success: false, error: "Unauthorized" },
        { status: 403 },
      );
    }

    if (
      document.verification &&
      document.verification.status !== "PENDING" &&
      document.verification.status !== "NEEDS_INFO"
    ) {
      return NextResponse.json(
        {
          success: false,
          error: "Cannot delete documents from processed verification",
        },
        { status: 400 },
      );
    }

    if (!(await deleteFromSupabase(document.storagePath))) {
      return NextResponse.json(
        {
          success: false,
          error: "Could not delete the file. Please try again.",
        },
        { status: 502 },
      );
    }
    await prisma.profileVerificationDocument.delete({
      where: { id: documentId },
    });

    return NextResponse.json({
      success: true,
      message: "Document deleted successfully",
    });
  } catch (error) {
    console.error("Document delete error:", error);
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "verification" } },
    );
    return NextResponse.json(
      { success: false, error: "Failed to delete document" },
      { status: 500 },
    );
  }
}
