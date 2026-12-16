import type { Tx } from "@/lib/prisma";
import { notifyTrialCancelled } from "@/lib/novu";
import type { StagedTrigger } from "@/lib/novu/outbox";
import {
  prepareTrialLifecycleEmail,
  stageTrialLifecycleEmail,
  type TrialLifecycleEmailArgs,
} from "@/lib/email/senders/booking";
import type { PreparedSpecEmails } from "@/lib/email/senders/shared";
import type { StagedRecipientEmail } from "@/lib/email/send-to-recipients";
import type { RequiredOverride } from "@/lib/notifications/required-notices";

export interface TrialCancelNotice {
  trialId: string;
  /** The bell audience: the trial's parties except the one who cancelled. */
  userIds: string[];
  /** The trial's learner, for whom the notice is service mail. */
  learnerUserId: string;
  required: RequiredOverride | undefined;
  consultantName: string;
  consulteeName: string;
  planTitle: string;
  dashboardUrl: string;
}

function emailArgs(n: TrialCancelNotice): TrialLifecycleEmailArgs {
  return {
    trialId: n.trialId,
    // The learner is emailed even when they cancelled: the bell still skips the actor.
    userIds: [...new Set([...n.userIds, n.learnerUserId])],
    attendeeUserIds: [n.learnerUserId],
    kind: "TRIAL_CANCELLED",
    requiredFor: n.required?.recipients,
    planTitle: n.planTitle,
    consultantName: n.consultantName,
    consulteeName: n.consulteeName,
    dashboardUrl: n.dashboardUrl,
  };
}

/** Renders the cancel email before the cancel's transaction opens; null when rendering failed. */
export function prepareTrialCancelNotice(
  n: TrialCancelNotice,
): Promise<PreparedSpecEmails | null> {
  return prepareTrialLifecycleEmail(emailArgs(n)).catch(() => null);
}

/** Stages the cancel notices on the cancel's transaction, so a failure rolls the cancel back; attempt after commit. */
export async function stageTrialCancelNotice(
  tx: Tx,
  n: TrialCancelNotice,
  pre: PreparedSpecEmails | null,
): Promise<{
  bells: Array<StagedTrigger | undefined>;
  emails: StagedRecipientEmail[];
}> {
  const bells =
    n.userIds.length > 0
      ? await notifyTrialCancelled(
          n.userIds,
          {
            consultantName: n.consultantName,
            consulteeName: n.consulteeName,
            planTitle: n.planTitle,
            status: "CANCELLED",
            dashboardUrl: n.dashboardUrl,
          },
          `trial-cancelled:${n.trialId}`,
          { tx, deferAttempt: true, required: n.required },
        )
      : [];
  const emails = await stageTrialLifecycleEmail(tx, emailArgs(n), pre);
  return { bells: (bells ?? []).map((b) => b?.staged), emails };
}
