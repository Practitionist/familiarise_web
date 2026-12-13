/**
 * Both sides' bell and email for a plan session the expert dropped or missed,
 * staged on the writing transaction and attempted after its commit
 * (`flushPlanSessionNotices`).
 */
import type { Tx } from "@/lib/prisma";
import { goHref } from "@/lib/dashboard/go";
import {
  stagePlanSessionNoticeEmail,
  type PlanSessionNoticeEmailArgs,
  type StagedRecipientEmail,
} from "@/lib/email/senders/booking";
import {
  DEFAULT_NOTIFICATION_TIMEZONE,
  formatNotificationDateTime,
  resolveRecipientTimezones,
} from "@/lib/novu/humanize";
import type { StagedTrigger } from "@/lib/novu/outbox";
import { stageBell } from "@/lib/novu/stage-bell";
import { flushNotificationsAfter } from "@/lib/novu/stage-then-attempt";
import { NOVU_WORKFLOWS, notificationScope } from "@/lib/novu/workflows";
import type { RequiredNoticeKind } from "@/lib/notifications/required-notices";
import { getAppUrl } from "@/lib/url";
import type { NoticeCopy, NoticeSide } from "./outcome-notice-copy";

interface PlanSessionParty {
  userId: string;
  side: NoticeSide;
  /** Set when this notice reaches the recipient whatever their switches say (`REQUIRED_NOTICE_KINDS`). */
  required?: RequiredNoticeKind;
}

export interface StagedPlanSessionNotices {
  emailType: PlanSessionNoticeEmailArgs["emailType"];
  bells: (StagedTrigger | null)[];
  emails: StagedRecipientEmail[];
}

/** One general-notice bell per party and one email to all of them, each in the recipient's own words and zone. */
export async function stagePlanSessionNotices(
  tx: Tx,
  args: {
    appointmentId: string;
    /** The booking's organisation, which scopes every bell as the outcome bells are. */
    organizationId: string | null;
    /** Dedupe prefix: one notice per party per key. */
    key: string;
    emailType: PlanSessionNoticeEmailArgs["emailType"];
    parties: readonly PlanSessionParty[];
    /** One side's words; `when` formats an instant in the recipient's zone. */
    copyFor: (side: NoticeSide, when: (at: Date) => string) => NoticeCopy;
  },
): Promise<StagedPlanSessionNotices> {
  const href = `${getAppUrl()}${goHref("auto", `appointments/${args.appointmentId}`)}`;
  const sideOf = new Map(args.parties.map((p) => [p.userId, p.side]));
  const copyIn = (userId: string, zone: string) =>
    args.copyFor(
      sideOf.get(userId) ?? "learner",
      (at) => formatNotificationDateTime(at, zone) ?? at.toISOString(),
    );
  const zones = await resolveRecipientTimezones(
    args.parties.map((p) => p.userId),
    tx,
  );
  const bells: (StagedTrigger | null)[] = [];
  for (const party of args.parties) {
    const copy = copyIn(
      party.userId,
      zones.get(party.userId) ?? DEFAULT_NOTIFICATION_TIMEZONE,
    );
    bells.push(
      await stageBell(tx, {
        workflowId: NOVU_WORKFLOWS.GENERAL_ANNOUNCEMENT,
        recipients: [party.userId],
        payload: {
          ...notificationScope(args.organizationId),
          title: copy.subject,
          content: copy.lines.join(" "),
          linkUrl: href,
        },
        dedupeKey: `${args.key}:${party.userId}`,
        entityRef: `appointment:${args.appointmentId}`,
        required: party.required,
      }),
    );
  }
  const emails = await stagePlanSessionNoticeEmail(tx, {
    emailType: args.emailType,
    appointmentId: args.appointmentId,
    userIds: args.parties.map((p) => p.userId),
    requiredFor: args.parties.filter((p) => p.required).map((p) => p.userId),
    noticeFor: (userId, zone) => ({ copy: copyIn(userId, zone), href }),
  });
  return { emailType: args.emailType, bells, emails };
}

/** Attempts the staged notices once their transaction committed; the outbox relays deliver a miss. */
export async function flushPlanSessionNotices(
  staged: StagedPlanSessionNotices | null,
  op: string,
): Promise<void> {
  if (!staged) return;
  await flushNotificationsAfter(
    {
      bells: staged.bells,
      emails: [{ rows: staged.emails, emailType: staged.emailType }],
    },
    op,
  );
}
