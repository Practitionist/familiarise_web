import { auth } from "@/lib/auth";
import { isRefusal } from "@/lib/errors/refusal";
import { callAuth, signedInAnswer } from "@/lib/mobile/v1/auth-answer";
import { mobileDoor, readMobileBody } from "@/lib/mobile/v1/door";
import {
  assertCodeTriesLeft,
  clearPasswordTries,
  recordWrongCode,
  spendPasswordTry,
  spendSignInIp,
} from "@/lib/mobile/v1/limits";
import { VerifyEmailRequest } from "@/schemas/mobile/v1/auth";

/** Confirms the address with the code and the sign-up password, and signs in. */
export const POST = mobileDoor("auth.verify-email", async (req) => {
  await spendSignInIp(req, "verify-email");
  const { email, code, password } = await readMobileBody(
    req,
    VerifyEmailRequest,
  );
  // It checks a password, so it spends the same tries as sign-in.
  await spendPasswordTry(req, email);
  await assertCodeTriesLeft(email);
  // The password is read by the hook of lib/auth/verification-password.ts.
  const body = { email, otp: code, password };
  const verified = await callAuth(() =>
    auth.api.verifyEmailOTP({ body, headers: req.headers, asResponse: true }),
  ).catch(async (error: unknown) => {
    if (isRefusal(error) && error.code === "INVALID_CODE") {
      await recordWrongCode(email);
    }
    throw error;
  });
  await clearPasswordTries(req, email);
  return signedInAnswer(verified);
});
