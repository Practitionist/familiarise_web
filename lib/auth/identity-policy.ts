import type { BetterAuthOptions } from "better-auth";
import { getOAuthState, isAPIError } from "better-auth/api";
import { z } from "zod";
import prisma from "@/lib/prisma";
import { assertSsoSessionAllowed } from "@/lib/sso/enforce-session";

type ValidateUserInfo = NonNullable<
  NonNullable<BetterAuthOptions["user"]>["validateUserInfo"]
>;

const GoogleClaimsSchema = z.object({
  email: z.string(),
  hd: z.string().min(1).optional(),
});

/**
 * Whether the provider itself runs the mailbox it vouches for. Google does for
 * gmail.com (googlemail.com is the same mailbox) and for a Workspace domain (`hd`); a Google account on any other
 * address, and every LinkedIn account, only once confirmed it by mail.
 */
export function providerOwnsMailbox(
  providerId: string,
  profile: Record<string, unknown> | undefined,
): boolean {
  if (providerId !== "google") return false;
  const claims = GoogleClaimsSchema.safeParse(profile);
  if (!claims.success) return false;
  return (
    !!claims.data.hd || /@(gmail|googlemail)\.com$/i.test(claims.data.email)
  );
}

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
