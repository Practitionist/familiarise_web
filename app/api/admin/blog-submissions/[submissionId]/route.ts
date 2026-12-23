import { NextRequest, NextResponse } from "next/server";

import { malformedIdResponse } from "@/lib/api/parse";
import { requireBackofficeSurface } from "@/lib/auth-helpers";
import { readBlogSubmission } from "@/lib/blog-submissions/read";
import { decideBlogSubmissionDoor } from "@/lib/blog-submissions/review";
import { apiError } from "@/lib/errors/api-error";

type Route = { params: Promise<{ submissionId: string }> };

/** GET /api/admin/blog-submissions/[submissionId]: one submission with every version's files. */
export async function GET(_req: NextRequest, { params }: Route) {
  const auth = await requireBackofficeSurface("blog.review");
  if (auth.error) return auth.error;
  const { user } = auth.session;
  try {
    const { submissionId } = await params;
    const malformed = malformedIdResponse(submissionId);
    if (malformed) return malformed;
    const submission = await readBlogSubmission(
      submissionId,
      String(user.role ?? ""),
    );
    if (!submission) {
      return NextResponse.json(
        { error: "Submission not found", code: "NOT_FOUND" },
        { status: 404 },
      );
    }
    return NextResponse.json(submission, {
      headers: { "Cache-Control": "private, no-store" },
    });
  } catch (error) {
    return apiError({
      tag: "[AdminBlogSubmission.GET]",
      error,
      userId: user.id,
    });
  }
}

/** PATCH /api/admin/blog-submissions/[submissionId]: request changes, approve or decline; audited. */
export async function PATCH(req: NextRequest, route: Route) {
  const malformed = malformedIdResponse((await route.params).submissionId);
  return malformed ?? decideBlogSubmissionDoor(req, route);
}
