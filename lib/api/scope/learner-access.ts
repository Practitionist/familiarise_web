import { NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { forbiddenResponse, isPrivileged } from "@/lib/auth-helpers";

/**
 * Opens a learner dashboard read: only ADMIN/STAFF or the profile's own
 * learner may read it, and the profile must exist. `deniedMessage` is the 403
 * sentence. On success `userId` is the profile's user; on refusal `response`
 * is the 400/403/404 the route returns as is.
 */
export async function openLearnerRead(input: {
  learnerId: string;
  user: { role: string | null | undefined; learnerProfileId?: string | null };
  deniedMessage: string;
}): Promise<
  { ok: true; userId: string } | { ok: false; response: NextResponse }
> {
  const { learnerId, user } = input;
  if (!isPrivileged(user.role) && user.learnerProfileId !== learnerId) {
    return { ok: false, response: forbiddenResponse(input.deniedMessage) };
  }
  if (!learnerId) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: "Learner ID is required" },
        { status: 400 },
      ),
    };
  }
  const learnerProfile = await prisma.learnerProfile.findUnique({
    where: { id: learnerId },
    select: { userId: true },
  });
  if (!learnerProfile) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: "Learner profile not found" },
        { status: 404 },
      ),
    };
  }
  return { ok: true, userId: learnerProfile.userId };
}
