import { mobileUser } from "@/lib/mobile/v1/auth-answer";
import {
  mobileDoor,
  mobileJson,
  requireMobileUser,
} from "@/lib/mobile/v1/door";
import { CurrentSessionResponse } from "@/schemas/mobile/v1/auth";

/** Whether the token is still good, and whose it is. The app asks at every launch. */
export const GET = mobileDoor("auth.session", async () => {
  const { session, user } = await requireMobileUser();
  return mobileJson(CurrentSessionResponse, {
    session: { expiresAt: session.expiresAt.toISOString() },
    user: mobileUser(user),
  });
});
