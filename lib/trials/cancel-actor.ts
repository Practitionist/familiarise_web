import prisma from "@/lib/prisma";
import { isPrivileged } from "@/lib/auth-helpers";
import { isHostOrgOperatorOf } from "@/lib/booking/cancel-actor";
import {
  isNamedExpertOfPlan,
  trialPlanOf,
} from "@/lib/enterprise/membership-guards";
import type { CancelSide } from "@/lib/payments/operations/refund-cause";

type TrialParties = Parameters<typeof trialPlanOf>[0] & {
  learnerProfileId: string;
};

type TrialUser = {
  id: string;
  role?: string | null;
  expertProfileId?: string | null;
  learnerProfileId?: string | null;
};

/**
 * The trial's expert once out of the organisation that owns its plan: they
 * change nothing on it. Its learner and platform staff are judged on their own.
 */
export async function isFormerTrialExpert(
  trial: TrialParties,
  user: Omit<TrialUser, "id">,
): Promise<boolean> {
  if (
    isPrivileged(user.role) ||
    user.expertProfileId !== trial.expertProfileId ||
    user.learnerProfileId === trial.learnerProfileId
  ) {
    return false;
  }
  return !(await isNamedExpertOfPlan(
    prisma,
    trialPlanOf(trial),
    user.expertProfileId,
  ));
}

export interface TrialCancelActor {
  isLearner: boolean;
  /** The trial's expert today, whose cancel of a confirmed trial is a strike; never one who has left. */
  isTrialExpert: boolean;
  /** Acts for the organisation that owns the plan, not as a side of the trial. */
  forOrganisation: boolean;
  /** The learner, the expert, or a catalog manager of the organisation that owns the plan. */
  isParty: boolean;
  /** Whose cancel this is for the refund and the notices. */
  side: CancelSide;
}

/**
 * Who is cancelling this trial, or null when they may not. The preview and the
 * cancel both ask it, so the figure shown is the figure refunded.
 */
export async function resolveTrialCancelActor(
  trial: TrialParties,
  user: TrialUser,
): Promise<TrialCancelActor | null> {
  const isLearner = user.learnerProfileId === trial.learnerProfileId;
  const plan = trialPlanOf(trial);
  const isTrialExpert = await isNamedExpertOfPlan(
    prisma,
    plan,
    user.expertProfileId,
  );
  // Being on the trial beats managing it: a manager who booked it cancels as its learner.
  const forOrganisation =
    !isLearner &&
    !isTrialExpert &&
    (await isHostOrgOperatorOf(user.id, plan.organizationId));
  const isParty = isLearner || isTrialExpert || forOrganisation;
  if (!isParty && !isPrivileged(user.role)) return null;
  let side: CancelSide = "staff";
  if (isLearner) side = "consultee";
  else if (isTrialExpert) side = "consultant";
  else if (forOrganisation) side = "organisation";
  return {
    isLearner,
    isTrialExpert,
    forOrganisation,
    isParty,
    side,
  };
}
