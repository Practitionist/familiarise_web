import { auth } from "@/lib/auth";
import { recordReauthentication } from "@/lib/auth/record-reauthentication";
import { callAuth, signedInAnswer } from "@/lib/mobile/v1/auth-answer";
import {
  mobileDoor,
  readMobileBody,
  requireMobileUser,
} from "@/lib/mobile/v1/door";
import { spend } from "@/lib/mobile/v1/limits";
import { MobileRefusal, unauthenticated } from "@/lib/mobile/v1/refusal";
import prisma from "@/lib/prisma";
import { reauthLimiter } from "@/lib/rate-limit";
import { ChangePasswordRequest } from "@/schemas/mobile/v1/auth";

/**
 * Changes the password and ends every session. The answer carries the new one
 * of this device. The right current password is the fresh proof the change needs
 * (lib/auth/step-up.ts), so it is checked and recorded first.
 */
export const POST = mobileDoor("auth.change-password", async (req) => {
  const { user, session } = await requireMobileUser();
  // The same budget as the web's step-up dialog: both guess this password.
  await spend(reauthLimiter, user.id);
  const { currentPassword, newPassword } = await readMobileBody(
    req,
    ChangePasswordRequest,
  );
  const credential = await prisma.account.findFirst({
    where: { userId: user.id, providerId: "credential" },
    select: { id: true },
  });
  if (!credential) {
    throw new MobileRefusal({
      code: "NO_PASSWORD",
      httpStatus: 409,
      userMessage:
        'This account has no password yet. To set one, sign out and choose "Forgot password?".',
    });
  }
  const headers = req.headers;
  const wrongPassword = ({ code }: { code: string | undefined }) =>
    code === "INVALID_PASSWORD" || code === "PASSWORD_TOO_LONG"
      ? new MobileRefusal({
          code: "INVALID_CREDENTIALS",
          httpStatus: 422,
          userMessage: "Your current password is not right.",
        })
      : null;
  await callAuth(
    () =>
      auth.api.verifyPassword({
        body: { password: currentPassword },
        headers,
        asResponse: true,
      }),
    wrongPassword,
  );
  if (!(await recordReauthentication(session.id, user.id))) {
    throw unauthenticated();
  }
  const changed = await callAuth(
    () =>
      auth.api.changePassword({
        body: { currentPassword, newPassword, revokeOtherSessions: true },
        headers,
        asResponse: true,
      }),
    wrongPassword,
  );
  return signedInAnswer(changed);
});
