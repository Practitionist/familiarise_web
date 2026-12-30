import { mobileDoor, requireMobileUser } from "@/lib/mobile/v1/door";
import { finishOnboarding } from "@/lib/mobile/v1/onboarding";
import { completeOnboardingGate } from "@/lib/onboarding/complete-gate";

/** Finishes onboarding for an invited person or a member: date of birth and consent. */
export const POST = mobileDoor("onboarding.gate", async (req) => {
  const session = await requireMobileUser();
  const { user } = session;
  return finishOnboarding(
    req,
    session,
    "mobile.onboarding-gate",
    (body, provenance) =>
      completeOnboardingGate(
        {
          id: user.id,
          email: user.email,
          emailVerified: user.emailVerified === true,
          onboardingCompleted: user.onboardingCompleted,
        },
        body,
        provenance,
      ),
  );
});
