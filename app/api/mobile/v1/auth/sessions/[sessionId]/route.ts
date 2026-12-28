import { stampSessionEnds } from "@/lib/auth/session-access-log";
import { revokeSessionById } from "@/lib/auth/session-revoke";
import {
  mobileDoor,
  mobileEmpty,
  requireId,
  requireMobileUser,
} from "@/lib/mobile/v1/door";
import { spend } from "@/lib/mobile/v1/limits";
import prisma from "@/lib/prisma";
import { sessionMgmtUserLimiter } from "@/lib/rate-limit";

/** Ends one device's session. One that is gone, or somebody else's, answers the same 204. */
export const DELETE = mobileDoor<{ params: Promise<{ sessionId: string }> }>(
  "auth.revoke-session",
  async (_req, { params }) => {
    const { user } = await requireMobileUser();
    const sessionId = requireId((await params).sessionId);
    await spend(sessionMgmtUserLimiter, `session-mgmt-user:${user.id}`);
    const { ended } = await revokeSessionById(prisma, user.id, sessionId);
    await stampSessionEnds(ended);
    return mobileEmpty(204);
  },
);
