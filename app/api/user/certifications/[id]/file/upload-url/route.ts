import { NextResponse } from "next/server";

import { getSession } from "@/lib/auth-server";
import {
  answerFileRoute,
  fileApiError,
  parseJsonBody,
} from "@/lib/documents/api-error";
import { applyRateLimit, documentUploadUrlLimiter } from "@/lib/rate-limit";
import { createCertificateUpload } from "@/lib/profiles/certificate-file";
import { CertificateUploadUrlRequestSchema } from "@/lib/profiles/certificate-file-contract";

/**
 * POST /api/user/certifications/[id]/file/upload-url
 * A signed upload URL under `certifications/<userId>/` for the caller's own certification.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  return answerFileRoute(async () => {
    const session = await getSession();
    if (!session?.user?.id) return fileApiError("UNAUTHORIZED");
    const userId = session.user.id;
    const limited = await applyRateLimit(
      documentUploadUrlLimiter,
      `certificate-file:${userId}`,
    );
    if (limited) return limited;
    const body = await parseJsonBody(
      request,
      CertificateUploadUrlRequestSchema,
    );
    const { id } = await params;
    const minted = await createCertificateUpload(userId, id, body);
    return NextResponse.json(minted, {
      headers: { "Cache-Control": "private, no-store" },
    });
  }, "certifications");
}
