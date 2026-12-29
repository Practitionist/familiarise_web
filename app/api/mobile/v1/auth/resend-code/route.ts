import { auth } from "@/lib/auth";
import { sendingStoppedError } from "@/lib/auth/sending-stop-policy";
import { scheduleAfter } from "@/lib/api/after-safe";
import { emailUnavailable } from "@/lib/mobile/v1/auth-answer";
import { mobileDoor, mobileEmpty, readMobileBody } from "@/lib/mobile/v1/door";
import { spendCode, spendMailIp } from "@/lib/mobile/v1/limits";
import { EmailRequest } from "@/schemas/mobile/v1/auth";

/** Mails a new verification code. The work starts after the answer, so its time names no account. */
export const POST = mobileDoor("auth.resend-code", async (req) => {
  await spendMailIp(req, "resend-code");
  const { email } = await readMobileBody(req, EmailRequest);
  await spendCode("verify", email);
  if (await sendingStoppedError()) throw emailUnavailable();
  const headers = new Headers(req.headers);
  void scheduleAfter(
    () =>
      auth.api.sendVerificationOTP({
        body: { email, type: "email-verification" },
        headers,
      }),
    "mobile:resend-code",
  );
  return mobileEmpty(202);
});
