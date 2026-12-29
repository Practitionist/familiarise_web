import { sendPasswordResetCode } from "@/lib/auth/password-reset-code";
import { sendingStoppedError } from "@/lib/auth/sending-stop-policy";
import { scheduleAfter } from "@/lib/api/after-safe";
import { emailUnavailable } from "@/lib/mobile/v1/auth-answer";
import { mobileDoor, mobileEmpty, readMobileBody } from "@/lib/mobile/v1/door";
import { spendCode, spendMailIp } from "@/lib/mobile/v1/limits";
import { EmailRequest } from "@/schemas/mobile/v1/auth";

/** Mails a reset code. The work starts after the answer, so its time names no account. */
export const POST = mobileDoor("auth.forgot-password", async (req) => {
  await spendMailIp(req, "forgot-password");
  const { email } = await readMobileBody(req, EmailRequest);
  await spendCode("reset", email);
  if (await sendingStoppedError()) throw emailUnavailable();
  void scheduleAfter(
    () => sendPasswordResetCode(email),
    "mobile:forgot-password",
  );
  return mobileEmpty(202);
});
