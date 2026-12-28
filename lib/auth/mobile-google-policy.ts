import { createHash } from "node:crypto";
import type { BetterAuthOptions } from "better-auth";
import { z } from "zod";
import { providerOwnsMailbox } from "@/lib/auth/provider-mailbox";

type ValidateUserInfo = NonNullable<
  NonNullable<BetterAuthOptions["user"]>["validateUserInfo"]
>;
type Refusal = { error: string; errorDescription: string };

// Better Auth takes a Google token for an hour after it was issued.
const REPLAY_WINDOW_MS = 2 * 60 * 60 * 1000;

const BodySchema = z.object({ idToken: z.object({ token: z.string() }) });

/**
 * One token opens one session. Keyed on the part Google signed: the signature's
 * own text can be respelled and still verify.
 */
async function firstUse(
  ctx: Parameters<ValidateUserInfo>[1],
): Promise<boolean> {
  const { token } = BodySchema.parse(ctx.body).idToken;
  const signed = token.slice(0, token.lastIndexOf("."));
  return ctx.context.internalAdapter.reserveVerificationValue({
    identifier: `google-id-token:${createHash("sha256").update(signed).digest("hex")}`,
    value: "used",
    expiresAt: new Date(Date.now() + REPLAY_WINDOW_MS),
  });
}

/**
 * What the app's Google door asks on top of the site's rules, once Google's
 * signature and the nonce are checked and before anything is written. An
 * address Google does not run gets one answer, whether or not an account has it.
 */
export async function mobileGoogleRefusal(
  { user, source }: Parameters<ValidateUserInfo>[0],
  ctx: Parameters<ValidateUserInfo>[1],
): Promise<Refusal | null> {
  if (!(await firstUse(ctx))) {
    return {
      error: "INVALID_ID_TOKEN",
      errorDescription: "This Google sign-in was already used. Try again.",
    };
  }
  const linked = source.action === "sign-in";
  if (
    user.emailVerified !== true ||
    (!linked &&
      !providerOwnsMailbox(source.oauth?.providerId, source.oauth?.profile))
  ) {
    return {
      error: "PROVIDER_EMAIL_NOT_TRUSTED",
      errorDescription:
        "This Google account can't be used to sign in here. If you have an account, sign in with your email and password.",
    };
  }
  return null;
}
