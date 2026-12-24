import { BlogSubmissionStatus } from "@prisma/client";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

import { requireBackofficeSurface } from "@/lib/auth-helpers";
import { readPageParams } from "@/lib/backoffice/list-paging";
import { readBlogSubmissionQueue } from "@/lib/blog-submissions/read";
import { apiError } from "@/lib/errors/api-error";

const statusSchema = z.nativeEnum(BlogSubmissionStatus).optional();

/** GET /api/admin/blog-submissions: one page, longest waiting first; without `?status`, the set the badge counts. */
export async function GET(req: NextRequest) {
  const auth = await requireBackofficeSurface("blog.review");
  if (auth.error) return auth.error;
  try {
    const { searchParams } = new URL(req.url);
    const status = statusSchema.safeParse(
      searchParams.get("status") ?? undefined,
    );
    if (!status.success) {
      return NextResponse.json(
        { error: "Unknown submission status", code: "INVALID_STATUS" },
        { status: 400 },
      );
    }
    return NextResponse.json(
      await readBlogSubmissionQueue(status.data, readPageParams(searchParams)),
      { headers: { "Cache-Control": "private, no-store" } },
    );
  } catch (error) {
    return apiError({
      tag: "[AdminBlogSubmissions.GET]",
      error,
      userId: auth.session.user.id,
    });
  }
}
