import { NextResponse } from "next/server";

import { malformedIdResponse } from "@/lib/api/parse";
import { requireApiAuth } from "@/lib/auth-helpers";
import { withdrawBlogSubmission } from "@/lib/blog-submissions/submit";
import { apiError } from "@/lib/errors/api-error";

/** DELETE /api/consultant/blog-submissions/[submissionId]: the author withdraws an article that is not decided yet. */
export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ submissionId: string }> },
) {
  const auth = await requireApiAuth();
  if (auth.error) return auth.error;
  const userId = auth.session.user.id;
  try {
    const { submissionId } = await params;
    const malformed = malformedIdResponse(submissionId);
    if (malformed) return malformed;
    await withdrawBlogSubmission(userId, submissionId);
    return NextResponse.json({ withdrawn: true });
  } catch (error) {
    return apiError({ tag: "[BlogSubmissions.DELETE]", error, userId });
  }
}
