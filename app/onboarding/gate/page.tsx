import type { Metadata } from "next";
import { redirect } from "next/navigation";
import prisma from "@/lib/prisma";
import { requireAuth } from "@/lib/auth-guard";
import { safeSameOriginPath } from "@/lib/navigation/safe-path";
import { OnboardingShell } from "@/components/onboarding/OnboardingShell";
import { OnboardingGateForm } from "@/components/onboarding/OnboardingGateForm";
import { PAGE_TITLE } from "@/components/onboarding/parts";
import { cn } from "@/utils/tailwind";
import { canUseOnboardingGate } from "@/utils/onboarding-completion";

export const metadata: Metadata = {
  title: "One last step | Familiarise",
  robots: { index: false, follow: false },
};

/**
 * The one onboarding gate for invitees and org members (invite accept, SSO
 * JIT): date of birth and consent, then straight back to `callbackUrl`.
 */
export default async function OnboardingGatePage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const session = await requireAuth();
  const params = await searchParams;
  const rawCallback =
    typeof params.callbackUrl === "string" ? params.callbackUrl : null;
  const callbackUrl = safeSameOriginPath(rawCallback) ?? "/dashboard";

  if (session.user.onboardingCompleted === true) redirect(callbackUrl);

  const eligible = await canUseOnboardingGate(prisma, {
    id: session.user.id,
    email: session.user.email,
    emailVerified: session.user.emailVerified === true,
  });
  if (!eligible) {
    redirect(`/form/onboarding?callbackUrl=${encodeURIComponent(callbackUrl)}`);
  }

  const stored = await prisma.user.findUnique({
    where: { id: session.user.id },
    select: { dateOfBirth: true },
  });

  return (
    <OnboardingShell>
      <div className="grid items-start gap-7 pt-2 md:pt-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.7fr)] lg:gap-[5vw]">
        <div>
          <h1
            className={cn(
              PAGE_TITLE,
              "text-[clamp(2.25rem,4.2vw,4.5rem)] leading-[1.05]",
            )}
          >
            One last step
          </h1>
          <p className="mt-4 max-w-[30em] text-lg">
            Confirm your age and agree to how we handle your data.
          </p>
        </div>
        <OnboardingGateForm
          callbackUrl={callbackUrl}
          defaultDateOfBirth={stored?.dateOfBirth?.toISOString().slice(0, 10)}
        />
      </div>
    </OnboardingShell>
  );
}
