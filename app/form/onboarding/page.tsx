import { getSession } from "@/lib/auth-server";
import { isHostOrgsEnabled } from "@/lib/enterprise/feature-flag";
import { canAddExpertIdentity } from "@/utils/onboarding-shared";
import { OnboardingWizard } from "./OnboardingWizard";

/**
 * The layout has already run `requireNotOnboarded`; this reads the same
 * (request-cached) session to decide add mode on the server, never from the URL alone.
 */
export default async function OnboardingPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const [session, params] = await Promise.all([getSession(), searchParams]);
  const addIdentity =
    params.add === "EXPERT" &&
    !!session?.user &&
    canAddExpertIdentity(session.user);
  return (
    <OnboardingWizard
      addIdentity={addIdentity}
      missingProfile={params.error === "missing_profile"}
      hostOrgsEnabled={isHostOrgsEnabled()}
    />
  );
}
