import { NextResponse } from "next/server";

import { requireApiAuth } from "@/lib/auth-helpers";
import { BlogFileUploadUrlRequestSchema } from "@/lib/blog-submissions/contract";
import { createBlogFileUpload } from "@/lib/blog-submissions/files";
import { answerFileRoute, parseJsonBody } from "@/lib/documents/api-error";
import { applyRateLimit, documentUploadUrlLimiter } from "@/lib/rate-limit";

/** POST /api/consultant/blog-submissions/files/upload-url: a signed staging upload for one article or image. */
export async function POST(request: Request) {
  return answerFileRoute(async () => {
    const auth = await requireApiAuth();
    if (auth.error) return auth.error;
    const userId = auth.session.user.id;
    const limited = await applyRateLimit(
      documentUploadUrlLimiter,
      `blog-file:${userId}`,
    );
    if (limited) return limited;
    const body = await parseJsonBody(request, BlogFileUploadUrlRequestSchema);
    return NextResponse.json(await createBlogFileUpload(userId, body), {
      headers: { "Cache-Control": "private, no-store" },
    });
  }, "blog-submissions");
}
