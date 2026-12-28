import { auth } from "@/lib/auth";
import { callAuth } from "@/lib/mobile/v1/auth-answer";
import { mobileDoor, mobileEmpty, readMobileBody } from "@/lib/mobile/v1/door";
import { spendCode, spendMailIp } from "@/lib/mobile/v1/limits";
import { SignUpRequest } from "@/schemas/mobile/v1/auth";

/** Creates an account and mails a code. The answer is the same for an address that has one. */
export const POST = mobileDoor("auth.sign-up", async (req) => {
  await spendMailIp(req, "sign-up");
  const body = await readMobileBody(req, SignUpRequest);
  await spendCode("verify", body.email);
  await callAuth(() =>
    auth.api.signUpEmail({ body, headers: req.headers, asResponse: true }),
  );
  return mobileEmpty(202);
});
