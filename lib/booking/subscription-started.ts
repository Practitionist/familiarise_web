// The learner's started bell and required email, staged once per plan in the
// transaction of its first approval; the caller attempts them after commit.

import type { Tx } from "@/lib/prisma";
import { notifySubscriptionStarted } from "@/lib/novu";
import { notificationScope } from "@/lib/novu/workflows";
import { buyerBookingsHref } from "@/lib/novu/resolve-href";
import type { StagedNotificationBundle } from "@/lib/novu/stage-then-attempt";
import type { SubscriptionLifecycleEmailArgs } from "@/lib/email/senders/booking";
import type { PreparedSpecEmails } from "@/lib/email/senders/shared";

export interface SubscriptionStartedArgs {
  mentorshipId: string;
  learnerUserId: string;
  learnerName: string | null;
  planTitle: string;
  consultantName: string;
  /** The funding organisation; its appointments page is the learner's link. */
  organizationId: string | null;
}

function emailArgs(
  args: SubscriptionStartedArgs,
): SubscriptionLifecycleEmailArgs {
  return {
    subscriptionId: args.mentorshipId,
    userIds: [args.learnerUserId],
    kind: "SUBSCRIPTION_STARTED",
    planTitle: args.planTitle,
    consultantName: args.consultantName,
    dashboardUrl: buyerBookingsHref(args.organizationId),
  };
}

/** Renders the started email outside any transaction, for {@link stageSubscriptionStartedTx}. */
export async function prepareSubscriptionStarted(
  args: SubscriptionStartedArgs,
): Promise<PreparedSpecEmails> {
  const { prepareSubscriptionLifecycleEmail } =
    await import("@/lib/email/senders/booking");
  return prepareSubscriptionLifecycleEmail(emailArgs(args));
}

/**
 * The plan's first approval, read after this transaction's own status write: exactly one
 * history row into APPROVED and none out of it. A re-approval, a self-edge or a plan
 * approved before history was kept fails it.
 */
async function isFirstApproval(tx: Tx, mentorshipId: string): Promise<boolean> {
  const rows = await tx.bookingStatusHistory.findMany({
    where: {
      entity: "MENTORSHIP",
      entityId: mentorshipId,
      OR: [{ toStatus: "APPROVED" }, { fromStatus: "APPROVED" }],
    },
    select: { fromStatus: true },
    take: 2,
  });
  return rows.length === 1 && rows[0].fromStatus !== "APPROVED";
}

/**
 * Stages the learner's started bell and required email on `tx` when this approval is the
 * plan's first; a template that cannot render for them rolls the approval back.
 */
export async function stageSubscriptionStartedTx(
  tx: Tx,
  args: SubscriptionStartedArgs | null,
  pre?: PreparedSpecEmails | null,
): Promise<StagedNotificationBundle> {
  if (!args || !(await isFirstApproval(tx, args.mentorshipId))) return {};
  const email = emailArgs(args);
  const bell = await notifySubscriptionStarted(
    args.learnerUserId,
    {
      subscriptionId: args.mentorshipId,
      planTitle: args.planTitle,
      consultantName: args.consultantName,
      consulteeName: args.learnerName ?? undefined,
      dashboardUrl: email.dashboardUrl,
      ...notificationScope(args.organizationId),
    },
    `sub:${args.mentorshipId}:started`,
    { tx },
  );
  // Loaded on demand: only a plan's first approval needs the email stack.
  const { stageSubscriptionLifecycleEmailOrAbort } =
    await import("@/lib/email/senders/booking");
  const rows = await stageSubscriptionLifecycleEmailOrAbort(tx, email, pre);
  return {
    bells: [bell.staged],
    emails: [{ rows, emailType: "SUBSCRIPTION_STARTED" }],
  };
}
