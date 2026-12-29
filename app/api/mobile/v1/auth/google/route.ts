import { createHash } from "node:crypto";
import { auth } from "@/lib/auth";
import { providerOwnsMailbox } from "@/lib/auth/provider-mailbox";
import { callAuth, signedInAnswer } from "@/lib/mobile/v1/auth-answer";
import { mobileDoor, readMobileBody } from "@/lib/mobile/v1/door";
import { spendSignInIp } from "@/lib/mobile/v1/limits";
import { MobileRefusal } from "@/lib/mobile/v1/refusal";
import { GoogleRequest } from "@/schemas/mobile/v1/auth";

const NOT_TRUSTED =
  "This Google account can't be used to sign in here. If you have an account, sign in with your email and password.";

const refusal = (code: string, httpStatus: number, userMessage: string) =>
  new MobileRefusal({ code, httpStatus, userMessage });

/** Only for a token whose signature Better Auth has already checked. */
function claimsOf(idToken: string): unknown {
  const payload = idToken.split(".")[1] ?? "";
  return JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
}

function refusalOf(
  code: string | undefined,
  message: string | undefined,
  idToken: string,
): MobileRefusal | null {
  switch (code) {
    case "INVALID_TOKEN":
    case "INVALID_ID_TOKEN":
    case "FAILED_TO_GET_USER_INFO":
    case "USER_EMAIL_NOT_FOUND":
      return refusal(
        "INVALID_ID_TOKEN",
        401,
        "Google sign-in could not be confirmed. Try again.",
      );
    case "PROVIDER_NOT_FOUND":
    case "ID_TOKEN_NOT_SUPPORTED":
      return refusal(
        "PROVIDER_UNAVAILABLE",
        503,
        "Google sign-in is not available right now. Sign in with your email and password.",
      );
    case "NO_ACCOUNT_FOR_GOOGLE":
      return refusal(code, 404, message ?? "No account uses this sign-in.");
    case "PROVIDER_EMAIL_NOT_TRUSTED":
      return refusal(code, 403, NOT_TRUSTED);
    case "OAUTH_LINK_ERROR":
      // Better Auth answers this for an unverified account before our policy runs, so the
      // address is judged here: only its owner may learn that an account has it.
      return providerOwnsMailbox("google", claimsOf(idToken))
        ? refusal(
            "ACCOUNT_NOT_LINKED",
            403,
            "An account with this email exists, and Google is not one of its sign-in methods. Sign in with your password.",
          )
        : refusal("PROVIDER_EMAIL_NOT_TRUSTED", 403, NOT_TRUSTED);
    default:
      return null;
  }
}

/** Signs in an existing account with a Google ID token; it never creates one. */
export const POST = mobileDoor("auth.google", async (req) => {
  await spendSignInIp(req, "google");
  const { idToken, nonce } = await readMobileBody(req, GoogleRequest);
  const signedIn = await callAuth(
    () =>
      auth.api.signInSocial({
        body: {
          provider: "google",
          idToken: {
            token: idToken,
            // The app gave Google the hash and sends the nonce itself, so a stolen token is not enough.
            nonce: createHash("sha256").update(nonce).digest("hex"),
          },
        },
        headers: req.headers,
        asResponse: true,
      }),
    ({ code, message }) => refusalOf(code, message, idToken),
  );
  return signedInAnswer(signedIn);
});
