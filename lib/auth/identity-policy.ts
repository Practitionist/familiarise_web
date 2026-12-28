import type { BetterAuthOptions } from "better-auth";
import { getOAuthState, isAPIError } from "better-auth/api";
import prisma from "@/lib/prisma";
import { mobileGoogleRefusal } from "@/lib/auth/mobile-google-policy";
import { providerOwnsMailbox } from "@/lib/auth/provider-mailbox";
import { isMobileRequest } from "@/lib/mobile/v1/request-scope";
import { assertSsoSessionAllowed } from "@/lib/sso/enforce-session";

type ValidateUserInfo = NonNullable<
  NonNullable<BetterAuthOptions["user"]>["validateUserInfo"]
>;

/** Connecting a provider from account settings, where a session already proves the account. */
async function isLinkFromSettings(path: string | undefined): Promise<boolean> {
  return path === "/link-social" || !!(await getOAuthState())?.link;
}

/**
 * `user.validateUserInfo` for the social providers, on the redirect and the
 * ID-token route alike, before a user or a link is written. A sign-in with an
 * already linked provider is not judged again.
 */
export const socialIdentityPolicy: ValidateUserInfo = async (
  { user, source },
  ctx,
) => {
  if (!source.oauth || source.method !== "oauth") return;
  const mobile = isMobileRequest();
  if (mobile) {
    const refused = await mobileGoogleRefusal({ user, source }, ctx);
    if (refused) return refused;
  }
  if (source.action === "sign-in") return;
  if (user.emailVerified !== true) {
    return {
      error: "EMAIL_NOT_VERIFIED",
      errorDescription: "Verify this email address with the provider first.",
    };
  }
  if (await isLinkFromSettings(ctx.path)) return;
  try {
    await assertSsoSessionAllowed(prisma, {
      email: user.email,
      path: ctx.path,
      providerId: undefined,
    });
  } catch (refusal) {
    if (!isAPIError(refusal)) throw refusal;
    return {
      error: "SSO_REQUIRED",
      errorDescription: refusal.body?.message,
    };
  }
  if (mobile && source.action === "create-user") {
    return {
      error: "NO_ACCOUNT_FOR_GOOGLE",
      errorDescription:
        "No account uses this Google sign-in yet. Create your account with your email, or on the web.",
    };
  }
  if (
    source.action === "link-account" &&
    !providerOwnsMailbox(source.oauth.providerId, source.oauth.profile)
  ) {
    return {
      error: "LINK_FROM_SETTINGS",
      errorDescription:
        "Sign in the way you did before, then connect this provider in your account settings.",
    };
  }
};
