import { NextResponse } from "next/server";

import { getSession } from "@/lib/auth-server";
import {
  answerFileRoute,
  fileApiError,
  parseJsonBody,
} from "@/lib/documents/api-error";
import { applyRateLimit, documentCommitLimiter } from "@/lib/rate-limit";
import { commitCertificateFile } from "@/lib/profiles/certificate-file";
import { CertificateCommitRequestSchema } from "@/lib/profiles/certificate-file-contract";

/**
 * POST /api/user/certifications/[id]/file/commit
 * Checks the uploaded file by its bytes and size and attaches it to the caller's own certification.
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
      documentCommitLimiter,
      `certificate-file:${userId}`,
    );
    if (limited) return limited;
    const body = await parseJsonBody(request, CertificateCommitRequestSchema);
    const { id } = await params;
    const file = await commitCertificateFile(userId, id, body);
    return NextResponse.json(
      { file },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  }, "certifications");
}
