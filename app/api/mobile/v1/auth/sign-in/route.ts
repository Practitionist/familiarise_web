import { auth } from "@/lib/auth";
import { callAuth, signedInAnswer } from "@/lib/mobile/v1/auth-answer";
import { mobileDoor, readMobileBody } from "@/lib/mobile/v1/door";
import {
  clearPasswordTries,
  spendPasswordTry,
  spendSignInIp,
} from "@/lib/mobile/v1/limits";
import { SignInRequest } from "@/schemas/mobile/v1/auth";

export const POST = mobileDoor("auth.sign-in", async (req) => {
  await spendSignInIp(req, "sign-in");
  const body = await readMobileBody(req, SignInRequest);
  await spendPasswordTry(req, body.email);
  const signedIn = await callAuth(() =>
    auth.api.signInEmail({ body, headers: req.headers, asResponse: true }),
  );
  await clearPasswordTries(req, body.email);
  return signedInAnswer(signedIn);
});
