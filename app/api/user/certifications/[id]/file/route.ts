import { NextResponse } from "next/server";

import { getSession } from "@/lib/auth-server";
import { answerFileRoute, fileApiError } from "@/lib/documents/api-error";
import { authorizeCertificateFile } from "@/lib/documents/file-access";
import { serveAuthorizedFile } from "@/lib/documents/file-download";
import { removeCertificateFile } from "@/lib/profiles/certificate-file";

type Params = { params: Promise<{ id: string }> };

/**
 * GET /api/user/certifications/[id]/file
 * A 60-second signed redirect for the certification's owner and verification
 * reviewers; everyone else, signed in or not, gets 404.
 */
export async function GET(request: Request, { params }: Params) {
  return answerFileRoute(async () => {
    const session = await getSession();
    if (!session?.user?.id) return fileApiError("NOT_FOUND");
    const { id } = await params;
    const access = await authorizeCertificateFile(
      { id: session.user.id, role: session.user.role },
      id,
    );
    return serveAuthorizedFile(request, access);
  }, "certifications");
}

/** DELETE: removes the file from the caller's own certification. */
export async function DELETE(_request: Request, { params }: Params) {
  return answerFileRoute(async () => {
    const session = await getSession();
    if (!session?.user?.id) return fileApiError("UNAUTHORIZED");
    const { id } = await params;
    const removed = await removeCertificateFile(session.user.id, id);
    return NextResponse.json(removed, {
      headers: { "Cache-Control": "private, no-store" },
    });
  }, "certifications");
}
