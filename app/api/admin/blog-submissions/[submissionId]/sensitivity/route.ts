import type { NextRequest } from "next/server";

import { malformedIdResponse } from "@/lib/api/parse";
import { flagBlogSubmissionDoor } from "@/lib/blog-submissions/review";

/** PATCH /api/admin/blog-submissions/[submissionId]/sensitivity: sets the sensitive flag; only an admin may clear it. Needs a reason; audited. */
export async function PATCH(
  req: NextRequest,
  route: { params: Promise<{ submissionId: string }> },
) {
  const malformed = malformedIdResponse((await route.params).submissionId);
  return malformed ?? flagBlogSubmissionDoor(req, route);
}
