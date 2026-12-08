import { isOperatorRole } from "@/lib/auth/operator-session-policy";

export type BookingBlock = "backoffice" | "own-plan";

/**
 * Why a signed-in viewer may not book this expert's plans, or null. Personas
 * compose, so an expert may book another expert; never their own plan.
 */
export function bookingBlockFor(
  viewer:
    | { role?: string | null; consultantProfileId?: string | null }
    | null
    | undefined,
  expertProfileId: string,
): BookingBlock | null {
  if (!viewer) return null;
  if (isOperatorRole(viewer.role)) return "backoffice";
  if (
    viewer.consultantProfileId &&
    viewer.consultantProfileId === expertProfileId
  ) {
    return "own-plan";
  }
  return null;
}

export const BOOKING_BLOCK_COPY: Record<
  BookingBlock,
  { title: string; body: string }
> = {
  backoffice: {
    title: "Personal account required",
    body: "Back-office accounts can't book. Sign in with a personal account to book this expert.",
  },
  "own-plan": {
    title: "This is your own plan",
    body: "Learners book it from this page; you can't book a session with yourself.",
  },
};

export interface TrialEligibility {
  isEligible: boolean;
  reason?: string;
}

/** Whether this viewer may book a trial of the plan, as the trial button reads it. */
export async function readTrialEligibility(
  fetchFn: typeof fetch,
  query: { userId: string; expertProfileId: string; mentorshipPlanId: string },
): Promise<TrialEligibility> {
  const profileResponse = await fetchFn(
    `/api/profiles/consultee?userId=${query.userId}`,
  );
  // No learner profile yet (an expert's first booking): the booking creates it.
  if (profileResponse.status === 404) return { isEligible: true };
  if (!profileResponse.ok) {
    return { isEligible: false, reason: "Could not verify profile" };
  }
  const { data: learnerProfile } = await profileResponse.json();
  if (!learnerProfile?.id) return { isEligible: true };
  const eligibilityResponse = await fetchFn(
    `/api/trials/check-eligibility?learnerProfileId=${learnerProfile.id}&consultantProfileId=${query.expertProfileId}&mentorshipPlanId=${query.mentorshipPlanId}`,
  );
  if (!eligibilityResponse.ok) return { isEligible: true };
  const { data } = await eligibilityResponse.json();
  return { isEligible: data.isEligible, reason: data.reason };
}
