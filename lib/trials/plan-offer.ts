import type { Prisma } from "@prisma/client";

import type { Db } from "@/lib/prisma";
import {
  isPublicExpertProfile,
  publicProfileFacts,
} from "@/lib/profiles/public-profile";
import { blockingTrialWhere } from "@/lib/trials/eligibility";

/** "held": the learner has a live or delivered trial with the expert; "paused": the expert takes no new bookings. */
export type TrialOffer = "open" | "held" | "paused";

/** What `trialOfferFor` reads of a plan. */
export const trialOfferPlanSelect = {
  id: true,
  trialEnabled: true,
  status: true,
  visibility: true,
  archivedAt: true,
  expertProfileId: true,
  expertProfile: {
    select: { isAcceptingRequests: true, ...publicProfileFacts },
  },
} satisfies Prisma.MentorshipPlanSelect;

/**
 * The trial a page may offer this viewer on the plan, or null when there is
 * none to speak of. It only chooses what to show; `POST /api/trials` decides.
 */
export async function trialOfferFor(
  db: Pick<Db, "trial">,
  plan: Prisma.MentorshipPlanGetPayload<{
    select: typeof trialOfferPlanSelect;
  }>,
  viewer: {
    learnerProfileId?: string | null;
    expertProfileId?: string | null;
  } | null,
): Promise<TrialOffer | null> {
  // The expert's public page books the trial, and it lists only plans on public sale.
  const listed =
    plan.status !== "DRAFT" &&
    plan.visibility !== "ORG_ONLY" &&
    !plan.archivedAt &&
    isPublicExpertProfile(plan.expertProfile);
  if (!plan.trialEnabled || !listed) return null;
  if (viewer?.expertProfileId === plan.expertProfileId) return null;
  if (!plan.expertProfile.isAcceptingRequests) return "paused";
  if (!viewer?.learnerProfileId) return "open";
  const held = await db.trial.findFirst({
    where: blockingTrialWhere({
      learnerProfileId: viewer.learnerProfileId,
      expertProfileId: plan.expertProfileId,
    }),
    select: { id: true },
  });
  return held ? "held" : "open";
}
