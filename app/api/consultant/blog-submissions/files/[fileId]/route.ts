import { NextResponse } from "next/server";

import { malformedIdResponse } from "@/lib/api/parse";
import { requireApiAuth } from "@/lib/auth-helpers";
import { removePendingBlogFile } from "@/lib/blog-submissions/files";
import { answerFileRoute } from "@/lib/documents/api-error";

/** DELETE /api/consultant/blog-submissions/files/[fileId]: removes a file the caller has not submitted. */
export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ fileId: string }> },
) {
  return answerFileRoute(async () => {
    const auth = await requireApiAuth();
    if (auth.error) return auth.error;
    const { fileId } = await params;
    const malformed = malformedIdResponse(fileId);
    if (malformed) return malformed;
    await removePendingBlogFile(auth.session.user.id, fileId);
    return NextResponse.json({ removed: true });
  }, "blog-submissions");
}
