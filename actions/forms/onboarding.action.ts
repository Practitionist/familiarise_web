"use server";

import { headers } from "next/headers";
import { consentProvenance } from "@/lib/newsletter/consent-link";
import {
  addExpertIdentity,
  processOnboardingData,
} from "@/utils/onboarding-server";
import { resolveOnboardingEmailUpdate } from "@/utils/onboarding-shared";
import { getSession } from "@/lib/auth-server";
import {
  readIdentitySeed,
  type IdentitySeed,
} from "@/lib/onboarding/identity-seed";
import { applyRateLimit, onboardingSubmitLimiter } from "@/lib/rate-limit";

// #region Main Server Action
export async function updateOnboardingInformationAction(
  userId: string,
  body: unknown,
): Promise<{
  success: boolean;
  user?: Record<string, unknown>;
  error?: string;
  /** Typed refusal: the server's code and the payload field it is about. */
  code?: string;
  field?: string;
  index?: number;
  verificationWarning?: string;
  verificationDeferred?: boolean;
}> {
  const session = await getSession();
  if (!session?.user?.id) {
    return { success: false, error: "Unauthorized" };
  }
  // Onboarding is self-only.
  if (session.user.id !== userId) {
    return { success: false, error: "Forbidden" };
  }

  // The session email is verified at signup; the onboarding body must not
  // move the row onto a different address without re-verification.
  const bodyEmail =
    typeof body === "object" && body !== null
      ? (body as Record<string, unknown>).email
      : undefined;
  const emailCheck = resolveOnboardingEmailUpdate({
    bodyEmail,
    sessionEmail: session.user.email,
  });
  if (!emailCheck.ok) {
    return { success: false, error: emailCheck.error };
  }

  // One submit runs a multi-table CAS transaction + slot fan-out, so cap
  // retry/double-click storms per user. Fail-open on Redis outage matches
  // applyRateLimit's deliberate #1125 semantics.
  const limited = await applyRateLimit(
    onboardingSubmitLimiter,
    session.user.id,
  );
  if (limited) {
    return {
      success: false,
      error: "Too many requests. Please try again later.",
    };
  }

  return processOnboardingData(
    userId,
    body,
    consentProvenance(await headers()),
  );
}
// #endregion

/**
 * Add an expert identity to an onboarded LEARNER / ORG_OPERATOR account
 * (the wizard's add mode). Same email and rate-limit checks as first-time onboarding.
 */
export async function addExpertIdentityAction(
  userId: string,
  body: unknown,
): Promise<{
  success: boolean;
  user?: Record<string, unknown>;
  error?: string;
  /** Typed refusal: the server's code and the payload field it is about. */
  code?: string;
  field?: string;
  index?: number;
  verificationWarning?: string;
  verificationDeferred?: boolean;
}> {
  const session = await getSession();
  if (!session?.user?.id) {
    return { success: false, error: "Unauthorized" };
  }
  if (session.user.id !== userId) {
    return { success: false, error: "Forbidden" };
  }
  const bodyEmail =
    typeof body === "object" && body !== null
      ? (body as Record<string, unknown>).email
      : undefined;
  const emailCheck = resolveOnboardingEmailUpdate({
    bodyEmail,
    sessionEmail: session.user.email,
  });
  if (!emailCheck.ok) {
    return { success: false, error: emailCheck.error };
  }
  const limited = await applyRateLimit(
    onboardingSubmitLimiter,
    session.user.id,
  );
  if (limited) {
    return {
      success: false,
      error: "Too many requests. Please try again later.",
    };
  }
  return addExpertIdentity(userId, body, consentProvenance(await headers()));
}

/**
 * The identity fields the add-mode wizard pre-fills step 0 with. Self only;
 * dates are ISO strings for the wizard's Zod reviver.
 */
export async function loadIdentitySeedAction(): Promise<
  { success: true; seed: IdentitySeed } | { success: false; error: string }
> {
  const session = await getSession();
  if (!session?.user?.id) return { success: false, error: "Unauthorized" };
  const seed = await readIdentitySeed(session.user.id);
  return seed
    ? { success: true, seed }
    : { success: false, error: "User not found" };
}
