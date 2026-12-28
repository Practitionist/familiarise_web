"use server";

import { headers } from "next/headers";
import { consentProvenance } from "@/lib/newsletter/consent-link";
import { getSession } from "@/lib/auth-server";
import {
  completeOnboardingGate,
  type OnboardingGateResult,
} from "@/lib/onboarding/complete-gate";
import { applyRateLimit, onboardingSubmitLimiter } from "@/lib/rate-limit";

/** The gate page's submit, for the session user only. */
export async function completeOnboardingGateAction(
  input: unknown,
): Promise<
  OnboardingGateResult | { success: false; error: string; code?: undefined }
> {
  const session = await getSession();
  if (!session?.user?.id) return { success: false, error: "Unauthorized" };
  const user = session.user;

  const limited = await applyRateLimit(onboardingSubmitLimiter, user.id);
  if (limited) {
    return {
      success: false,
      error: "Too many requests. Please try again later.",
    };
  }
  return completeOnboardingGate(
    {
      id: user.id,
      email: user.email,
      emailVerified: user.emailVerified === true,
      onboardingCompleted: user.onboardingCompleted === true,
    },
    input,
    consentProvenance(await headers()),
  );
}
