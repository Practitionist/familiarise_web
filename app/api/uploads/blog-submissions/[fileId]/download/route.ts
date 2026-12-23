import { PlatformRole } from "@prisma/client";
import { z } from "zod";

import { malformedIdResponse } from "@/lib/api/parse";
import { requireApiAuth } from "@/lib/auth-helpers";
import { hasBackofficePermission } from "@/lib/auth/backoffice-permissions";
import { authorizeBlogFile } from "@/lib/blog-submissions/files";
import { answerFileRoute } from "@/lib/documents/api-error";
import { serveAuthorizedFile } from "@/lib/documents/file-download";

const roleSchema = z.nativeEnum(PlatformRole).nullable().catch(null);

/**
 * GET /api/uploads/blog-submissions/[fileId]/download: a 60-second attachment link for the file's
 * uploader, or for staff with `blog.review` once it is submitted; anyone else gets 404.
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ fileId: string }> },
) {
  return answerFileRoute(async () => {
    const auth = await requireApiAuth();
    if (auth.error) return auth.error;
    const { user } = auth.session;
    const { fileId } = await params;
    const malformed = malformedIdResponse(fileId);
    if (malformed) return malformed;
    const access = await authorizeBlogFile(
      {
        id: user.id,
        isReviewer: hasBackofficePermission(
          roleSchema.parse(user.role),
          "blog.review",
        ),
      },
      fileId,
    );
    return serveAuthorizedFile(request, access);
  }, "blog-submissions");
}
