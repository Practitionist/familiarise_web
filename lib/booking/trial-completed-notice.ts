import type { Tx } from "@/lib/prisma";
import { notifyTrialCompleted } from "@/lib/novu/service";
import type { StagedTrigger } from "@/lib/novu/outbox";
import {
  prepareTrialLifecycleEmail,
  stageTrialLifecycleEmailOrAbort,
  type TrialLifecycleEmailArgs,
} from "@/lib/email/senders/booking";
import type { PreparedSpecEmails } from "@/lib/email/senders/shared";
import type { StagedRecipientEmail } from "@/lib/email/send-to-recipients";
import { getAppUrl } from "@/lib/url";
import { EXPERT_ABSENCE } from "./misses";

export interface TrialCompletedParties {
  trialId: string;
  consultantUserId: string | null | undefined;
  consulteeUserId: string | null | undefined;
  consultantName: string;
  consulteeName: string;
  planTitle: string;
  mentorshipPlanId: string;
  startsAt?: Date | null;
  /** Where the expert's bell opens. */
  dashboardUrl: string;
}

/** The plan the trial was for, where the learner continues with the expert. */
export function trialContinueUrl(subscriptionPlanId: string): string {
  return `${getAppUrl()}/checkout/plans/subscription/${encodeURIComponent(subscriptionPlanId)}`;
}

/** The learner's "Continue with {expert}" email; none when the trial has no learner. */
function learnerEmailArgs(
  args: TrialCompletedParties,
): TrialLifecycleEmailArgs | null {
  const learner = args.consulteeUserId;
  if (!learner) return null;
  return {
    trialId: args.trialId,
    userIds: [learner],
    attendeeUserIds: [learner],
    kind: "TRIAL_COMPLETED",
    planTitle: args.planTitle,
    consultantName: args.consultantName,
    consulteeName: args.consulteeName,
    consulteeUserId: learner,
    ...(args.consultantUserId
      ? { consultantUserId: args.consultantUserId }
      : {}),
    startsAt: args.startsAt ?? null,
    dashboardUrl: trialContinueUrl(args.mentorshipPlanId),
  };
}

/** Renders the learner's email before the completing transaction; null when that failed, and the transaction renders it itself. */
export async function prepareTrialCompletedNotice(
  args: TrialCompletedParties,
): Promise<PreparedSpecEmails | null> {
  const email = learnerEmailArgs(args);
  if (!email) return null;
  try {
    return await prepareTrialLifecycleEmail(email);
  } catch {
    return null;
  }
}

/**
 * The learner gets "Continue with {expert}" by bell and email, the expert a bell,
 * staged in the completing transaction so a failed write or render rolls the completion back.
 * Nothing is sent for a trial the expert missed.
 */
export async function stageTrialCompletedNotices(
  tx: Tx,
  args: TrialCompletedParties,
  pre: PreparedSpecEmails | null,
): Promise<{
  bells: Array<StagedTrigger | undefined>;
  emails: StagedRecipientEmail[];
}> {
  // Nobody continues with an expert who did not come, whatever door completed the trial.
  const missed = await tx.appointmentOccurrence.findFirst({
    where: { appointment: { trial: { id: args.trialId } }, ...EXPERT_ABSENCE },
    select: { id: true },
  });
  if (missed) return { bells: [], emails: [] };
  // One key for the route and the sweep, so a trial completed by both rings once.
  const completedKey = `trial-completed:${args.trialId}`;
  const dateTime = args.startsAt?.toISOString();
  const base = {
    consultantName: args.consultantName,
    consulteeName: args.consulteeName,
    planTitle: args.planTitle,
    status: "COMPLETED",
    ...(dateTime ? { dateTime } : {}),
  };
  const opts = { tx, deferAttempt: true };
  const learner = args.consulteeUserId;
  const expert = args.consultantUserId;
  const learnerBells = learner
    ? await notifyTrialCompleted(
        [learner],
        {
          ...base,
          continueWith: args.consultantName,
          dashboardUrl: trialContinueUrl(args.mentorshipPlanId),
        },
        completedKey,
        opts,
      )
    : [];
  const expertBells =
    expert && expert !== learner
      ? await notifyTrialCompleted(
          [expert],
          { ...base, dashboardUrl: args.dashboardUrl },
          completedKey,
          opts,
        )
      : [];
  const email = learnerEmailArgs(args);
  return {
    bells: [...learnerBells, ...expertBells].map((r) => r.staged),
    emails: email ? await stageTrialLifecycleEmailOrAbort(tx, email, pre) : [],
  };
}
