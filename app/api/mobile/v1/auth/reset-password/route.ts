import { auth } from "@/lib/auth";
import { networkPrefix, signInThrottle } from "@/lib/auth/account-throttle";
import { isBackofficeRole } from "@/lib/auth/operator-session-policy";
import { callAuth } from "@/lib/mobile/v1/auth-answer";
import { mobileDoor, mobileEmpty, readMobileBody } from "@/lib/mobile/v1/door";
import {
  clearPasswordTries,
  spendPasswordTry,
  spendSignInIp,
} from "@/lib/mobile/v1/limits";
import prisma from "@/lib/prisma";
import { ResetPasswordRequest } from "@/schemas/mobile/v1/auth";

// Not six digits, so it matches no stored code.
const NEVER_RIGHT = "staff";

/** Sets a new password with the emailed code. Every session of the account ends. */
export const POST = mobileDoor("auth.reset-password", async (req) => {
  await spendSignInIp(req, "reset-password");
  const { email, code, newPassword } = await readMobileBody(
    req,
    ResetPasswordRequest,
  );
  await spendPasswordTry(req, `reset:${email}`);
  const user = await prisma.user.findUnique({
    where: { email },
    select: { role: true },
  });
  // Staff reset on the web. Refused as a wrong code, in the same steps, so the answer names nobody.
  const otp = isBackofficeRole(user?.role) ? NEVER_RIGHT : code;
  await callAuth(() =>
    auth.api.resetPasswordEmailOTP({
      body: { email, otp, password: newPassword },
      headers: req.headers,
      asResponse: true,
    }),
  );
  await Promise.all([
    signInThrottle.clear(email, networkPrefix(req.headers)),
    clearPasswordTries(req, email),
    clearPasswordTries(req, `reset:${email}`),
  ]);
  return mobileEmpty(204);
});
