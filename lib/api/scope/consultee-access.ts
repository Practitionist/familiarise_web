import { NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { forbiddenResponse, isPrivileged } from "@/lib/auth-helpers";

/**
 * Opens a consultee dashboard read: only ADMIN/STAFF or the profile's own
 * learner may read it, and the profile must exist. `deniedMessage` is the 403
 * sentence. On success `userId` is the profile's user; on refusal `response`
 * is the 400/403/404 the route returns as is.
 */
export async function openConsulteeRead(input: {
  consulteeId: string;
  user: { role: string | null | undefined; learnerProfileId?: string | null };
  deniedMessage: string;
}): Promise<
  { ok: true; userId: string } | { ok: false; response: NextResponse }
> {
  const { consulteeId, user } = input;
  if (!isPrivileged(user.role) && user.learnerProfileId !== consulteeId) {
    return { ok: false, response: forbiddenResponse(input.deniedMessage) };
  }
  if (!consulteeId) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: "Consultee ID is required" },
        { status: 400 },
      ),
    };
  }
  const learnerProfile = await prisma.learnerProfile.findUnique({
    where: { id: consulteeId },
    select: { userId: true },
  });
  if (!learnerProfile) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: "Consultee profile not found" },
        { status: 404 },
      ),
    };
  }
  return { ok: true, userId: learnerProfile.userId };
}
