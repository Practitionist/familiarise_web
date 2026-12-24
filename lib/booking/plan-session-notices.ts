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
import { reportSentryError } from "@/lib/observability/report";
import type { RunFailureReporter } from "@/lib/observability/run-failures";
import { getAppUrl } from "@/lib/url";
import type { NoticeCopy, NoticeSide } from "./outcome-notice-copy";

interface PlanSessionParty {
  userId: string;
  side: NoticeSide;
  /** Set when this notice reaches the recipient whatever their switches say (`REQUIRED_NOTICE_KINDS`). */
  required?: RequiredNoticeKind;
}

export interface StagedPlanSessionNotices {
  appointmentId: string;
  emailType: PlanSessionNoticeEmailArgs["emailType"];
  bells: (StagedTrigger | null)[];
  emails: StagedRecipientEmail[];
  /** Recipients whose email did not render; a required one left a `review:render_failed` row. */
  renderFailures: number;
}

/** One general-notice bell per side and zone and one email to all of them, each in the recipient's own words and zone. */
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
    /** Where one side's notice opens, as a path; null or absent opens the booking. */
    hrefFor?: (side: NoticeSide) => string | null;
  },
): Promise<StagedPlanSessionNotices> {
  const sideOf = new Map(args.parties.map((p) => [p.userId, p.side]));
  const hrefIn = (userId: string) =>
    `${getAppUrl()}${args.hrefFor?.(sideOf.get(userId) ?? "learner") ?? goHref("auto", `appointments/${args.appointmentId}`)}`;
  const copyIn = (userId: string, zone: string) =>
    args.copyFor(
      sideOf.get(userId) ?? "learner",
      (at) => formatNotificationDateTime(at, zone) ?? at.toISOString(),
    );
  const zones = await resolveRecipientTimezones(
    args.parties.map((p) => p.userId),
    tx,
  );
  // Everyone on one side in one zone reads the same words, so a full webinar stages a few bells, not one per seat.
  const groups = new Map<string, PlanSessionParty[]>();
  for (const party of args.parties) {
    const zone = zones.get(party.userId) ?? DEFAULT_NOTIFICATION_TIMEZONE;
    const alike = `${party.side}:${zone}:${party.required ?? ""}`;
    groups.set(alike, [...(groups.get(alike) ?? []), party]);
  }
  const bells: (StagedTrigger | null)[] = [];
  for (const [alike, [party, ...others]] of groups) {
    const copy = copyIn(
      party.userId,
      zones.get(party.userId) ?? DEFAULT_NOTIFICATION_TIMEZONE,
    );
    bells.push(
      await stageBell(tx, {
        workflowId: NOVU_WORKFLOWS.GENERAL_ANNOUNCEMENT,
        recipients: [party, ...others].map((p) => p.userId),
        payload: {
          ...notificationScope(args.organizationId),
          title: copy.subject,
          content: copy.lines.join(" "),
          linkUrl: hrefIn(party.userId),
        },
        dedupeKey: `${args.key}:${others.length > 0 ? alike : party.userId}`,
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
    noticeFor: (userId, zone) => ({
      copy: copyIn(userId, zone),
      href: hrefIn(userId),
    }),
  });
  return {
    appointmentId: args.appointmentId,
    emailType: args.emailType,
    bells,
    emails: emails.staged,
    renderFailures: emails.renderFailures,
  };
}

/** A sweep's failure goes to its run reporter (one event per run); a request's is reported once. */
export function reportPlanSessionFailure(
  failures: RunFailureReporter | undefined,
  op: string,
  error: unknown,
  context: Record<string, unknown>,
): void {
  if (failures) {
    failures.add(op, error, context);
    return;
  }
  reportSentryError(error, { subsystem: "bookings", op, extra: context });
}

/**
 * Attempts the staged notices once their transaction committed; the outbox relays deliver a miss.
 * Render failures go to a sweep's run reporter (one event per run), else one report for the request.
 */
export async function flushPlanSessionNotices(
  staged: StagedPlanSessionNotices | null,
  op: string,
  failures?: RunFailureReporter,
): Promise<void> {
  if (!staged) return;
  if (staged.renderFailures > 0) {
    reportPlanSessionFailure(
      failures,
      `${op}.notice-render`,
      new Error(
        `${staged.emailType} did not render for ${staged.renderFailures} recipient(s)`,
      ),
      { appointmentId: staged.appointmentId, count: staged.renderFailures },
    );
  }
  await flushNotificationsAfter(
    {
      bells: staged.bells,
      emails: [{ rows: staged.emails, emailType: staged.emailType }],
    },
    op,
  );
}
