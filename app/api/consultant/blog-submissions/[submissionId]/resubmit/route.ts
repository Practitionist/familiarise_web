import { NextRequest, NextResponse } from "next/server";

import { malformedIdResponse, parseJsonRequest } from "@/lib/api/parse";
import { scheduleAfter } from "@/lib/api/after-safe";
import { requireApiAuth } from "@/lib/auth-helpers";
import { BlogSubmissionInputSchema } from "@/lib/blog-submissions/contract";
import { resubmitBlogSubmission } from "@/lib/blog-submissions/submit";
import { apiError } from "@/lib/errors/api-error";
import { applyRateLimit, blogSubmitLimiter } from "@/lib/rate-limit";

/** POST /api/consultant/blog-submissions/[submissionId]/resubmit: a new version after staff asked for changes. */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ submissionId: string }> },
) {
  const auth = await requireApiAuth({ expectUser: true });
  if (auth.error) return auth.error;
  const userId = auth.session.user.id;
  try {
    const { submissionId } = await params;
    const malformed = malformedIdResponse(submissionId);
    if (malformed) return malformed;
    const limited = await applyRateLimit(
      blogSubmitLimiter,
      `blog-submit:${userId}`,
    );
    if (limited) return limited;
    const body = await parseJsonRequest(BlogSubmissionInputSchema, request);
    if (body.error) return body.error;
    const sent = await resubmitBlogSubmission(userId, submissionId, body.data);
    void scheduleAfter(sent.attemptNotice, "blog-submission:notice");
    return NextResponse.json(
      { id: submissionId, round: sent.round },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  } catch (error) {
    return apiError({ tag: "[BlogSubmissions.resubmit]", error, userId });
  }
}
