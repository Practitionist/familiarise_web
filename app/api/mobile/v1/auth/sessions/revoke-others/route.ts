import { stampSessionEnds } from "@/lib/auth/session-access-log";
import { revokeUserSessionsExcept } from "@/lib/auth/session-revoke";
import {
  mobileDoor,
  mobileEmpty,
  requireMobileUser,
} from "@/lib/mobile/v1/door";
import { spend } from "@/lib/mobile/v1/limits";
import prisma from "@/lib/prisma";
import { sessionMgmtUserLimiter } from "@/lib/rate-limit";

/** Ends every session but this one. */
export const POST = mobileDoor("auth.revoke-others", async () => {
  const { user, session } = await requireMobileUser();
  await spend(sessionMgmtUserLimiter, `session-mgmt-user:${user.id}`);
  const { ended } = await revokeUserSessionsExcept(prisma, user.id, session.id);
  await stampSessionEnds(ended);
  return mobileEmpty(204);
});
