import { NextResponse } from "next/server";
import * as Sentry from "@sentry/nextjs";

import { getSession } from "@/lib/auth-server";
import { applyRateLimit, documentCommitLimiter } from "@/lib/rate-limit";
import {
  VerificationCommitSchema,
  commitVerificationUpload,
  committedDocumentBody,
  verificationRefusal,
  verificationUploadGate,
} from "@/lib/verification/document-upload";

/**
 * POST /api/verification/documents/commit
 * Checks the uploaded object by its bytes and size and writes its unlinked
 * row; a submission links it later.
 */
export async function POST(request: Request) {
  try {
    const session = await getSession();
    if (!session?.user?.id) {
      return verificationRefusal(401, "Unauthorized");
    }
    const userId = session.user.id;

    const limited = await applyRateLimit(
      documentCommitLimiter,
      `verification-docs:${userId}`,
    );
    if (limited) return limited;

    const raw: unknown = await request.json().catch(() => undefined);
    const parsed = VerificationCommitSchema.safeParse(raw);
    if (!parsed.success) {
      return verificationRefusal(400, "Invalid upload.");
    }

    const gated = await verificationUploadGate(
      session.user,
      parsed.data.onboarding === true,
    );
    if (gated) return gated;

    const outcome = await commitVerificationUpload(userId, parsed.data);
    if (!outcome.ok) return outcome.response;
    return NextResponse.json(committedDocumentBody(outcome.document), {
      headers: { "Cache-Control": "private, no-store" },
    });
  } catch (error) {
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "verification" } },
    );
    return verificationRefusal(500, "Failed to upload document");
  }
}
