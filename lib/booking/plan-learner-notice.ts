/**
 * One bell to a mentorship's learner about the plan itself, sent once per key by the jobs that watch plans. Its words
 * are here, and every one names the plan's booking as the place to act.
 */
import prisma from "@/lib/prisma";
import { goHref } from "@/lib/dashboard/go";
import { deriveTransactionId } from "@/lib/novu/outbox";
import { stageBell } from "@/lib/novu/stage-bell";
import { flushNotificationsAfter } from "@/lib/novu/stage-then-attempt";
import { NOVU_WORKFLOWS, notificationScope } from "@/lib/novu/workflows";
import { getAppUrl } from "@/lib/url";

interface PlanLearnerNotice {
  title: string;
  content: string;
}

/** A week of the plan ended with sessions that were never placed. */
export const weekClosedNotice = (args: {
  planTitle: string;
  weekNumber: number;
  notPlaced: number;
}): PlanLearnerNotice => ({
  title: `Week ${args.weekNumber} ended with sessions not placed`,
  content: `Week ${args.weekNumber} of ${args.planTitle} ended with ${args.notPlaced === 1 ? "1 session" : `${args.notPlaced} sessions`} that never got a time. They stay on your plan, and any session not held by its end is refunded. If you'd rather stop now, cancel the plan from your booking: the sessions not yet held are refunded on its cancellation terms.`,
});

/** The plan reached its end while the result of one of its sessions is still open. */
export const planInReviewNotice = (planTitle: string): PlanLearnerNotice => ({
  title: "Your plan is in review",
  content: `${planTitle} has reached its end, and we're still confirming the result of one of its sessions. Any refund for sessions not held follows as soon as that is settled. There is nothing you need to do.`,
});

/** The outbox row one key leaves once its learner is told. */
export const planNoticeTransactionId = (key: string, learnerUserId: string) =>
  deriveTransactionId(
    NOVU_WORKFLOWS.GENERAL_ANNOUNCEMENT,
    [learnerUserId],
    {},
    key,
  );

/** Stages and attempts the bell; false when this key was already told. */
export async function tellPlanLearner(args: {
  key: string;
  learnerUserId: string;
  appointmentId: string;
  organizationId: string | null;
  notice: PlanLearnerNotice;
}): Promise<boolean> {
  const workflowId = NOVU_WORKFLOWS.GENERAL_ANNOUNCEMENT;
  const recipients = [args.learnerUserId];
  const told = await prisma.notificationOutbox.findUnique({
    where: {
      transactionId: planNoticeTransactionId(args.key, args.learnerUserId),
    },
    select: { id: true },
  });
  if (told) return false;
  const bell = await stageBell(prisma, {
    workflowId,
    recipients,
    payload: {
      ...notificationScope(args.organizationId),
      ...args.notice,
      linkUrl: `${getAppUrl()}${goHref("auto", `appointments/${args.appointmentId}`)}`,
    },
    dedupeKey: args.key,
    entityRef: `appointment:${args.appointmentId}`,
  });
  await flushNotificationsAfter({ bells: [bell] }, "plan-learner-notice");
  return bell !== null;
}
