import { NextRequest, NextResponse } from "next/server";

import { parseJsonRequest } from "@/lib/api/parse";
import { scheduleAfter } from "@/lib/api/after-safe";
import { requireApiAuth } from "@/lib/auth-helpers";
import { BlogSubmissionInputSchema } from "@/lib/blog-submissions/contract";
import { readOwnBlogSubmissions } from "@/lib/blog-submissions/read";
import { createBlogSubmission } from "@/lib/blog-submissions/submit";
import { apiError } from "@/lib/errors/api-error";
import { applyRateLimit, blogSubmitLimiter } from "@/lib/rate-limit";

const NO_STORE = { "Cache-Control": "private, no-store" };

/** GET /api/consultant/blog-submissions: the caller's own submissions and the files they have not submitted yet. */
export async function GET() {
  const auth = await requireApiAuth();
  if (auth.error) return auth.error;
  const userId = auth.session.user.id;
  try {
    return NextResponse.json(await readOwnBlogSubmissions(userId), {
      headers: NO_STORE,
    });
  } catch (error) {
    return apiError({ tag: "[BlogSubmissions.GET]", error, userId });
  }
}

/** POST /api/consultant/blog-submissions: an approved expert submits a new article. */
export async function POST(request: NextRequest) {
  const auth = await requireApiAuth({ expectUser: true });
  if (auth.error) return auth.error;
  const userId = auth.session.user.id;
  try {
    const limited = await applyRateLimit(
      blogSubmitLimiter,
      `blog-submit:${userId}`,
    );
    if (limited) return limited;
    const body = await parseJsonRequest(BlogSubmissionInputSchema, request);
    if (body.error) return body.error;
    const created = await createBlogSubmission(userId, body.data);
    void scheduleAfter(created.attemptNotice, "blog-submission:notice");
    return NextResponse.json(
      { id: created.id },
      { status: 201, headers: NO_STORE },
    );
  } catch (error) {
    return apiError({ tag: "[BlogSubmissions.POST]", error, userId });
  }
}
