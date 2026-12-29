import { defineRequestState, hasRequestState } from "@better-auth/core/context";
import {
  parseEmailVerified,
  type EmailVerifiedClaim,
} from "@/lib/sso/idp-claims";

/** Per callback: the account hooks see the ID token but not the userinfo answer. */
const claim = defineRequestState<EmailVerifiedClaim>(() => undefined);

/** `profile` is the userinfo body, whose `sub` the sso() plugin has matched to the ID token's. */
export async function keepUserinfoClaim(
  profile: Record<string, unknown> | undefined,
): Promise<void> {
  await claim.set(parseEmailVerified(profile?.email_verified));
}

export async function userinfoEmailVerified(): Promise<EmailVerifiedClaim> {
  return (await hasRequestState()) ? claim.get() : undefined;
}
