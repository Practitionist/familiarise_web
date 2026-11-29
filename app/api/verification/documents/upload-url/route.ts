import { NextResponse } from "next/server";
import * as Sentry from "@sentry/nextjs";

import { getSession } from "@/lib/auth-server";
import { applyRateLimit, documentUploadLimiter } from "@/lib/rate-limit";
import { normalizeDeclaredMime } from "@/lib/storage/sniff-mime";
import {
  ensureBucketExists,
  generateStorageFileName,
  supabaseAdmin,
} from "@/lib/supabase-storage-core";
import {
  VerificationUploadUrlSchema,
  preflightAdmission,
  verificationFolder,
  verificationRefusal,
  verificationUploadGate,
} from "@/lib/verification/document-upload";

/**
 * POST /api/verification/documents/upload-url
 * Mints a signed upload URL under `verification/<userId>/` after the gate and
 * the quota preflight; the commit repeats both against the stored object.
 */
export async function POST(request: Request) {
  try {
    const session = await getSession();
    if (!session?.user?.id) {
      return verificationRefusal(401, "Unauthorized");
    }
    const userId = session.user.id;

    // The quota bounds the total; the limiter bounds the rate.
    const limited = await applyRateLimit(
      documentUploadLimiter,
      `verification-docs:${userId}`,
    );
    if (limited) return limited;

    const raw: unknown = await request.json().catch(() => undefined);
    const parsed = VerificationUploadUrlSchema.safeParse(raw);
    if (!parsed.success) {
      return verificationRefusal(
        400,
        "Upload a PNG, JPG, WEBP or PDF file up to 10MB.",
      );
    }
    const body = parsed.data;

    const gated = await verificationUploadGate(
      session.user,
      body.onboarding === true,
    );
    if (gated) return gated;

    const preflight = await preflightAdmission(userId, body.fileSize);
    if (preflight) {
      return verificationRefusal(400, preflight.message, preflight.code);
    }

    if (!supabaseAdmin || !(await ensureBucketExists("documents"))) {
      return verificationRefusal(503, "Document storage is unavailable.");
    }
    const mimeType = normalizeDeclaredMime(body.mimeType);
    const storagePath = `${verificationFolder(userId)}${generateStorageFileName(mimeType)}`;
    const { data, error } = await supabaseAdmin.storage
      .from("documents")
      .createSignedUploadUrl(storagePath, { upsert: false });
    if (error || !data?.signedUrl) {
      Sentry.captureException(error ?? new Error("No signed upload URL"), {
        tags: { subsystem: "verification" },
      });
      return verificationRefusal(503, "Document storage is unavailable.");
    }

    return NextResponse.json(
      { uploadUrl: data.signedUrl, storagePath, mimeType },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  } catch (error) {
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "verification" } },
    );
    return verificationRefusal(500, "Failed to upload document");
  }
}
