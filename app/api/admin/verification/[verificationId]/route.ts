/**
 * PATCH /api/admin/verification/[verificationId]
 * Decide a request (approve, reject or ask for more): an audited door with a reason.
 */
import type { NextRequest } from "next/server";

import { malformedIdResponse } from "@/lib/api/parse";
import { reviewVerificationDoor } from "@/lib/verification/review-route";

export async function PATCH(
  req: NextRequest,
  route: { params: Promise<{ verificationId: string }> },
) {
  const malformed = malformedIdResponse((await route.params).verificationId);
  if (malformed) return malformed;
  return reviewVerificationDoor(req, route);
}
