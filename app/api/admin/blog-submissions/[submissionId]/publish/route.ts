import type { NextRequest } from "next/server";

import { malformedIdResponse } from "@/lib/api/parse";
import { publishBlogSubmissionDoor } from "@/lib/blog-submissions/review";

/** PATCH /api/admin/blog-submissions/[submissionId]/publish: records the live article's address on an approved submission; audited. */
export async function PATCH(
  req: NextRequest,
  route: { params: Promise<{ submissionId: string }> },
) {
  const malformed = malformedIdResponse((await route.params).submissionId);
  return malformed ?? publishBlogSubmissionDoor(req, route);
}
