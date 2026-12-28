import type { ConsentProvenance } from "@/lib/newsletter/consent-link";
import prisma from "@/lib/prisma";
import { OnboardingGateSchema } from "@/utils/onboarding";
import {
  canUseOnboardingGate,
  claimOnboardingCompletion,
  recordOnboardingConsent,
} from "@/utils/onboarding-completion";
import { OnboardingRefusedError } from "@/utils/onboarding-shared";

export type OnboardingGateResult =
  | { success: true }
  | { success: false; error: string; code?: string; field?: string };

/**
 * Completes onboarding for an invitee or org member, on the web and in the app:
 * an 18+ date of birth and consent, stamped server-side in one transaction with
 * the CAS claim.
 */
export async function completeOnboardingGate(
  user: {
    id: string;
    email: string;
    emailVerified: boolean;
    onboardingCompleted: boolean;
  },
  input: unknown,
  provenance: ConsentProvenance,
): Promise<OnboardingGateResult> {
  const parsed = OnboardingGateSchema.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const field = issue?.path[0];
    return {
      success: false,
      code: "VALIDATION",
      error: issue?.message ?? "Check your answers and try again.",
      ...(typeof field === "string" ? { field } : {}),
    };
  }

  if (user.onboardingCompleted) return { success: true };

  const eligible = await canUseOnboardingGate(prisma, {
    id: user.id,
    email: user.email,
    emailVerified: user.emailVerified,
  });
  if (!eligible) {
    return {
      success: false,
      code: "GATE_NOT_ELIGIBLE",
      error: "Finish setting up your account to continue.",
    };
  }

  const gate = parsed.data;
  try {
    await prisma.$transaction(async (tx) => {
      const claimed = await claimOnboardingCompletion(tx, user.id, {
        dateOfBirth: gate.dateOfBirth,
      });
      if (claimed) await recordOnboardingConsent(tx, user.id, gate, provenance);
    });
  } catch (error) {
    if (!(error instanceof OnboardingRefusedError)) throw error;
    return { success: false, code: error.code, error: error.message };
  }
  return { success: true };
}
