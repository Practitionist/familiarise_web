import { getSession } from "@/lib/auth-server";
import { answerFileRoute, fileApiError } from "@/lib/documents/api-error";
import { authorizeVerificationDocument } from "@/lib/documents/file-access";
import { serveAuthorizedFile } from "@/lib/documents/file-download";

/**
 * GET /api/verification/documents/[documentId]/download
 * Redirects to a 60-second signed link for the uploader, the owning
 * consultant, or ADMIN and STAFF; anyone else gets 404.
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ documentId: string }> },
) {
  return answerFileRoute(async () => {
    const session = await getSession();
    if (!session?.user?.id) return fileApiError("UNAUTHORIZED");
    const { documentId } = await params;
    const access = await authorizeVerificationDocument(
      { id: session.user.id, role: session.user.role },
      documentId,
    );
    return serveAuthorizedFile(request, access);
  }, "verification");
}
