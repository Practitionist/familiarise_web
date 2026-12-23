import { NextResponse } from "next/server";

import { requireApiAuth } from "@/lib/auth-helpers";
import { BlogFileCommitRequestSchema } from "@/lib/blog-submissions/contract";
import { commitBlogFile } from "@/lib/blog-submissions/files";
import { answerFileRoute, parseJsonBody } from "@/lib/documents/api-error";
import { applyRateLimit, documentCommitLimiter } from "@/lib/rate-limit";

/** POST /api/consultant/blog-submissions/files/commit: checks the uploaded bytes and answers the file a submission names. */
export async function POST(request: Request) {
  return answerFileRoute(async () => {
    const auth = await requireApiAuth();
    if (auth.error) return auth.error;
    const userId = auth.session.user.id;
    const limited = await applyRateLimit(
      documentCommitLimiter,
      `blog-file:${userId}`,
    );
    if (limited) return limited;
    const body = await parseJsonBody(request, BlogFileCommitRequestSchema);
    return NextResponse.json(await commitBlogFile(userId, body), {
      headers: { "Cache-Control": "private, no-store" },
    });
  }, "blog-submissions");
}
