/**
 * Booking lifecycle emails: booked, cancelled, rescheduled, reminder,
 * new request, unscheduled nudge, trial scheduled, window opened and event
 * seat opened.
 */

import {
  planShortfallLine,
  type PlanShortfall,
} from "@/schemas/plan-feasibility";
import { planTypeWord } from "@/lib/labels/plan-labels";
import { releasedEndsText } from "@/lib/novu/humanize";
import { refundNoticeText } from "@/lib/notifications/refund-wording";
import {
  appointmentReminderEntityRef,
  type ReminderWindowLabel,
} from "@/lib/notifications/reminder-key";
import { serviceMailRequiredFor } from "@/lib/notifications/required-notices";
import ClassDatesAddedEmail from "@/emails/booking/ClassDatesAddedEmail";
import ClassDatesLowEmail from "@/emails/booking/ClassDatesLowEmail";
import UnplacedWeeksEmail from "@/emails/booking/UnplacedWeeksEmail";
import * as React from "react";
import { Button, Section, Text } from "react-email";
import type { Tx } from "@/lib/prisma";
import {
  calendarFileUrl,
  calendarLinks,
  type CalendarSession,
} from "@/lib/appointments/calendar-links";
import AppointmentBookedEmail from "@/emails/booking/AppointmentBookedEmail";
import AppointmentCancelledEmail from "@/emails/booking/AppointmentCancelledEmail";
import AppointmentRescheduledEmail, {
  type RescheduleEmailOutcome,
} from "@/emails/booking/AppointmentRescheduledEmail";
import AppointmentReminderEmail from "@/emails/booking/AppointmentReminderEmail";
import ClassSessionEmail, {
  classSessionSubject,
  type ClassSessionEmailKind,
} from "@/emails/booking/ClassSessionEmail";
import EventSeatOpenedEmail from "@/emails/booking/EventSeatOpenedEmail";
import DocumentAndRecordingEmail, {
  documentAndRecordingSubject,
  type DocumentAndRecordingEmailKind,
} from "@/emails/booking/DocumentAndRecordingEmail";
import NewBookingRequestEmail from "@/emails/booking/NewBookingRequestEmail";
import TrialAndMentorshipEmail, {
  trialAndMentorshipSubject,
  type TrialAndMentorshipEmailKind,
} from "@/emails/booking/TrialAndMentorshipEmail";
import TrialScheduledEmail from "@/emails/booking/TrialScheduledEmail";
import WindowOpenedEmail from "@/emails/booking/WindowOpenedEmail";
import SessionOutcomeNoticeEmail from "@/emails/booking/SessionOutcomeNoticeEmail";
import type { NoticeCopy } from "@/lib/booking/outcome-notice-copy";
import { EmailLayout } from "@/emails/components/EmailLayout";
import {
  button,
  buttonContainer,
  heading,
  paragraph,
} from "@/emails/components/styles";
import { shownMoves, type SessionMove } from "@/lib/booking/session-moves";
import { SENDERS } from "../config";
import { loadEmailRecipients, type EmailRecipient } from "../preferences";
import {
  attemptStaged,
  prepareRecipientEmails,
  screenPreparedEmails,
  type ScreenedRecipientEmails,
  type SendToRecipientsResult,
  type StagedRecipientEmail,
} from "../send-to-recipients";
import { reportSentryError } from "@/lib/observability/report";
import {
  absolute,
  defineBudgetedEmailSender,
  defineLifecyclePreparer,
  defineLifecycleStager,
  defineRequiredLifecycleStager,
  greet,
  money,
  prepareBuiltSpec,
  prepareSpecEmails,
  stageBuiltSpec,
  stageSpecGuarded,
  stageSpecOncePerRecipient,
  stageSpecOncePerRecipientQuietly,
  stageSpecQuietly,
  whenText,
  type PreparedRecipientEmails,
  type PreparedSpecEmails,
  type RecipientClaim,
  type RecipientEmailSpec,
  type StagingTx,
} from "./shared";

export {
  attemptStaged,
  whenText,
  type SendToRecipientsResult,
  type StagedRecipientEmail,
};

/** A send required for anyone traces its render failure instead of losing it. */
const isRequired = (requiredFor: readonly string[] | undefined) =>
  (requiredFor?.length ?? 0) > 0;

/** Service mail for `owners`, plus any other required-notice recipients. */
function serviceSpec(
  owners: readonly (string | null | undefined)[],
  requiredFor?: readonly string[],
): Pick<RecipientEmailSpec, "requiredFor" | "traceRenderFailure"> {
  const ids = serviceMailRequiredFor(owners, requiredFor);
  return { requiredFor: ids, traceRenderFailure: isRequired(ids) };
}

export function refundOnItsWay(amountPaise: number, currency: string): string {
  return refundNoticeText(amountPaise, currency, false, "GATEWAY");
}

function humanType(appointmentType: string): string {
  return planTypeWord(appointmentType);
}

// ── Booked ──────────────────────────────────────────────────────────────────

export interface AppointmentBookedEmailArgs {
  appointmentId: string;
  learnerUserId: string;
  /** Null for a webinar or class seat, whose host side gets one bell a day instead. */
  expertUserId?: string | null;
  learnerName: string;
  expertName: string;
  planTitle: string;
  appointmentType: string;
  /** Null only for `subscribed`. */
  startsAt: Date | null;
  /** A mentorship bought before any session: only its expert is told, to schedule them. */
  subscribed?: boolean;
  /** With `subscribed`: its first sessions do not all fit the expert's open hours. */
  shortfall?: PlanShortfall | null;
  /** The organisation that paid, named to the learner alone. */
  paidBy?: string;
  /** The next session ahead, which the attendee's calendar links name; none means no links. */
  calendarSession?: CalendarSession | null;
  dashboardUrl: string;
  cancellationWindowText?: string;
}

function bookedSpec(args: AppointmentBookedEmailArgs): RecipientEmailSpec {
  const type = humanType(args.appointmentType);
  const role = (r: EmailRecipient) =>
    r.userId === args.learnerUserId ? "learner" : "expert";
  return {
    emailType: "APPOINTMENT_BOOKED",
    category: "APPOINTMENTS",
    ...serviceSpec([args.learnerUserId]),
    entityRef: `appointment:${args.appointmentId}`,
    subject: (r) =>
      role(r) === "learner"
        ? `Your ${type} with ${args.expertName} is confirmed`
        : args.subscribed
          ? `New mentorship: ${args.learnerName} for ${args.planTitle}`
          : `New booking: ${args.learnerName} for ${args.planTitle}`,
    render: (r) =>
      React.createElement(AppointmentBookedEmail, {
        role: role(r),
        recipientName: greet(r),
        otherPartyName:
          role(r) === "learner" ? args.expertName : args.learnerName,
        planTitle: args.planTitle,
        appointmentType: type,
        startsAtText: args.startsAt ? whenText(args.startsAt, r.zone) : null,
        subscribed: args.subscribed,
        shortfallText: args.shortfall
          ? planShortfallLine(
              args.shortfall,
              whenText(args.shortfall.refundAt, r.zone),
            )
          : undefined,
        paidBy: role(r) === "learner" ? args.paidBy : undefined,
        dashboardUrl: absolute(args.dashboardUrl),
        cancellationWindowText: args.cancellationWindowText,
        calendar:
          role(r) === "learner" && args.calendarSession
            ? calendarLinks({
                appointmentId: args.appointmentId,
                userId: r.userId,
                title: args.planTitle,
                ...args.calendarSession,
              })
            : null,
        unsubscribeUrl: r.unsubscribeUrl,
      }),
  };
}

function buildBookedEmail(args: AppointmentBookedEmailArgs) {
  const userIds = Array.from(
    new Set(
      [args.subscribed ? null : args.learnerUserId, args.expertUserId].filter(
        (id): id is string => !!id,
      ),
    ),
  );
  return { userIds, spec: bookedSpec(args) };
}

/** Renders the booked notices before the confirming transaction opens. */
export function prepareAppointmentBookedEmail(
  args: AppointmentBookedEmailArgs,
): Promise<PreparedSpecEmails> {
  return prepareBuiltSpec(buildBookedEmail, args);
}

export function stageAppointmentBookedEmail(
  tx: Tx,
  args: AppointmentBookedEmailArgs,
  pre?: PreparedSpecEmails | null,
): Promise<StagedRecipientEmail[]> {
  return stageBuiltSpec(tx, buildBookedEmail, args, pre);
}

// ── Cancelled ───────────────────────────────────────────────────────────────

interface CancelledEmailFields {
  userIds: string[];
  startsAt?: Date | null;
  cancelledBy: string;
  reason?: string | null;
  refundText?: string;
  refundUserIds?: string[];
  /** Whose booking it is: the buyer or attendee, for whom the cancellation is service mail. */
  attendeeUserIds: readonly (string | null | undefined)[];
  /** RELEASED: a new time was only asked for; the session keeps its own until one is set. */
  keepsTime?: boolean;
  /** Recipients the other party's change makes this a required notice for. */
  requiredFor?: readonly string[];
  /** The session could be in the attendees' calendars: their copy carries the file that takes it out. */
  onCalendar?: true;
  /** A host removed this one seat from a class or webinar; nothing was cancelled. */
  removedFrom?: { eventLabel: string; planTitle: string };
  /** A whole mentorship or class was cancelled, with its sessions still to come. */
  plan?: {
    kind: "mentorship" | "class";
    title: string;
    sessions: readonly Date[];
  };
  dashboardUrl: string;
}

/** A cancelled booking names its appointment, an ended request whichever row it was, and a declined request itself. */
export type AppointmentCancelledEmailArgs = CancelledEmailFields &
  (
    | {
        appointmentId: string;
        entityRef?: undefined;
        declinedRequestId?: undefined;
      }
    | {
        entityRef: string;
        appointmentId?: undefined;
        declinedRequestId?: undefined;
      }
    | {
        declinedRequestId: string;
        appointmentId?: undefined;
        entityRef?: undefined;
      }
  );

function cancelledEntityRef(args: AppointmentCancelledEmailArgs): string {
  if (args.declinedRequestId !== undefined) {
    return `request:${args.declinedRequestId}`;
  }
  return args.entityRef ?? `appointment:${args.appointmentId}`;
}

function cancelledSubject(
  args: AppointmentCancelledEmailArgs,
  zone: EmailRecipient["zone"],
): string {
  if (args.removedFrom) {
    return `You were removed from ${args.removedFrom.planTitle}`;
  }
  if (args.declinedRequestId !== undefined) {
    return "Your booking request was declined";
  }
  if (args.plan) {
    return `Your ${args.plan.kind} ${args.plan.title} was cancelled`;
  }
  if (args.startsAt) {
    return `Your session on ${whenText(args.startsAt, zone)} was cancelled`;
  }
  return "Your session was cancelled";
}

function cancelledPlanProps(
  plan: NonNullable<CancelledEmailFields["plan"]>,
  zone: string,
) {
  const { shown, more } = shownMoves(plan.sessions);
  return {
    kind: plan.kind,
    title: plan.title,
    sessionTexts: shown.map((at) => whenText(at, zone)),
    moreSessions: more,
  };
}

function buildCancelledEmail(args: AppointmentCancelledEmailArgs): {
  userIds: string[];
  spec: RecipientEmailSpec;
} {
  const showRefund = (r: EmailRecipient) =>
    !!args.refundText &&
    (!args.refundUserIds || args.refundUserIds.includes(r.userId));
  return {
    userIds: args.userIds,
    spec: {
      emailType: "APPOINTMENT_CANCELLED",
      category: "APPOINTMENTS",
      ...serviceSpec(args.attendeeUserIds, args.requiredFor),
      entityRef: cancelledEntityRef(args),
      subject: (r) => cancelledSubject(args, r.zone),
      render: (r) =>
        React.createElement(AppointmentCancelledEmail, {
          recipientName: greet(r),
          startsAtText: args.startsAt
            ? whenText(args.startsAt, r.zone)
            : undefined,
          cancelledBy: args.cancelledBy,
          reason: args.reason ?? undefined,
          refundText: showRefund(r) ? args.refundText : undefined,
          removedFrom: args.removedFrom,
          declined: args.declinedRequestId !== undefined,
          plan: args.plan && cancelledPlanProps(args.plan, r.zone),
          calendarUrl:
            args.onCalendar &&
            args.appointmentId !== undefined &&
            args.attendeeUserIds.includes(r.userId)
              ? calendarFileUrl(args.appointmentId, r.userId)
              : null,
          dashboardUrl: absolute(args.dashboardUrl),
          unsubscribeUrl: r.unsubscribeUrl,
        }),
    },
  };
}

export const sendAppointmentCancelledEmail =
  defineBudgetedEmailSender<AppointmentCancelledEmailArgs>(buildCancelledEmail);

export const stageAppointmentCancelledEmail =
  defineLifecycleStager<AppointmentCancelledEmailArgs>(buildCancelledEmail);

/** {@link stageAppointmentCancelledEmail} for a cancel that must not commit without its seats' required email. */
export const stageAppointmentCancelledEmailOrAbort =
  defineRequiredLifecycleStager<AppointmentCancelledEmailArgs>(
    buildCancelledEmail,
  );

export const prepareAppointmentCancelledEmail =
  defineLifecyclePreparer<AppointmentCancelledEmailArgs>(buildCancelledEmail);

// ── Rescheduled ─────────────────────────────────────────────────────────────

export interface AppointmentRescheduledEmailArgs {
  appointmentId: string;
  userIds: string[];
  outcome: RescheduleEmailOutcome;
  appointmentType: string;
  oldStartsAt?: Date | null;
  newStartsAt?: Date | null;
  proposedBy?: string;
  /** The learners among `userIds`; a MOVED copy carries the file that moves their calendar entry. */
  attendeeUserIds: readonly (string | null | undefined)[];
  respondBy?: Date | null;
  /** MOVED by a host: the free full-refund leave ends then. */
  leaveBy?: Date | null;
  /** MOVED: these recipients already hold another session at the new time. */
  clash?: boolean;
  /** MOVED: only the listed class sessions moved, the others keep their times. */
  onlySessions?: true;
  /** MOVED: a moved session's own share may be taken back until it starts. */
  shareBack?: true;
  /** A series move: every moved session, old time and new. */
  moves?: readonly SessionMove[];
  /** RELEASED: a new time was only asked for; the session keeps its own until one is set. */
  keepsTime?: boolean;
  /** Recipients the other party's change makes this a required notice for. */
  requiredFor?: readonly string[];
  dashboardUrl: string;
}

function buildRescheduledEmail(args: AppointmentRescheduledEmailArgs): {
  userIds: string[];
  spec: RecipientEmailSpec;
} {
  const type = humanType(args.appointmentType);
  const subjects: Record<RescheduleEmailOutcome, string> = {
    PROPOSED: `New time proposed for your ${type}`,
    MOVED: args.onlySessions
      ? `A session of your ${type} has moved`
      : `Your ${type} has moved`,
    RELEASED: args.keepsTime
      ? `New time asked for your ${type}`
      : `Your ${type} time was released`,
    DECLINED: `Proposed time declined for your ${type}`,
    WITHDRAWN: `Reschedule request withdrawn for your ${type}`,
    EXPIRED: `Your ${type} keeps its original time`,
  };
  return {
    userIds: args.userIds,
    spec: {
      emailType: "APPOINTMENT_RESCHEDULED",
      category: "APPOINTMENTS",
      requiredFor: args.requiredFor,
      traceRenderFailure: isRequired(args.requiredFor),
      entityRef: `appointment:${args.appointmentId}`,
      subject: () => subjects[args.outcome],
      render: (r) =>
        React.createElement(AppointmentRescheduledEmail, {
          outcome: args.outcome,
          recipientName: greet(r),
          appointmentType: type,
          oldStartsAtText: args.oldStartsAt
            ? whenText(args.oldStartsAt, r.zone)
            : undefined,
          newStartsAtText: args.newStartsAt
            ? whenText(args.newStartsAt, r.zone)
            : undefined,
          proposedBy: args.proposedBy,
          endsText: releasedEndsText(args.appointmentType),
          keepsTime: args.keepsTime,
          respondByText:
            args.outcome === "PROPOSED" && args.respondBy
              ? whenText(args.respondBy, r.zone)
              : undefined,
          leaveByText:
            args.outcome === "MOVED" && args.leaveBy
              ? whenText(args.leaveBy, r.zone)
              : undefined,
          clash: args.outcome === "MOVED" && args.clash === true,
          onlySessions: args.onlySessions,
          shareBack: args.shareBack,
          ...movesProps(args, r.zone),
          calendarUrl:
            args.outcome === "MOVED" && args.attendeeUserIds.includes(r.userId)
              ? calendarFileUrl(args.appointmentId, r.userId)
              : null,
          dashboardUrl: absolute(args.dashboardUrl),
          unsubscribeUrl: r.unsubscribeUrl,
        }),
    },
  };
}

function movesProps(args: AppointmentRescheduledEmailArgs, zone: string) {
  if (args.outcome !== "MOVED" || !args.moves || args.moves.length < 2) {
    return {};
  }
  const { shown, more } = shownMoves(args.moves);
  return {
    moves: shown.map((m) => ({
      fromText: whenText(m.from, zone),
      toText: whenText(m.to, zone),
    })),
    moreMoves: more,
  };
}

export const sendAppointmentRescheduledEmail =
  defineBudgetedEmailSender<AppointmentRescheduledEmailArgs>(
    buildRescheduledEmail,
  );

export const stageAppointmentRescheduledEmail =
  defineLifecycleStager<AppointmentRescheduledEmailArgs>(buildRescheduledEmail);

/** Outlives the 24 hours a crashed reschedule's key can be sent again. */
const RESCHEDULE_REQUEST_EMAIL_CLAIM_MS = 7 * 24 * 60 * 60 * 1000;

/** The same email for a reschedule request, once per person under `noticeKey`; a failure is reported, never thrown. */
export async function stageRescheduleRequestEmail(
  args: AppointmentRescheduledEmailArgs,
  noticeKey: string,
): Promise<StagedRecipientEmail[]> {
  const { userIds, spec } = buildRescheduledEmail(args);
  try {
    return await stageSpecOncePerRecipient(spec, userIds, {
      scope: "APPOINTMENT_RESCHEDULED",
      key: (userId) => `${noticeKey}:${userId}`,
      ttlMs: RESCHEDULE_REQUEST_EMAIL_CLAIM_MS,
    });
  } catch (error) {
    reportSentryError(error, {
      subsystem: "bookings",
      op: "reschedule-request-email",
    });
    return [];
  }
}

// ── Reminder ────────────────────────────────────────────────────────────────

/**
 * The `EmailOutbox.emailType` the reminder twin stages under. The reminder
 * sweep reads it back with the ref from `lib/notifications/reminder-key.ts`
 * to decide which sessions still owe a notice.
 */
export const APPOINTMENT_REMINDER_EMAIL_TYPE = "APPOINTMENT_REMINDER";

const WINDOW_WORDS: Record<ReminderWindowLabel, string> = {
  "24h": "tomorrow",
  "1h": "in about an hour",
  "15m": "in a few minutes",
};

export interface AppointmentReminderEmailArgs {
  appointmentId: string;
  occurrenceId: string;
  userIds: string[];
  collaboratorUserIds?: string[];
  windowLabel: ReminderWindowLabel;
  expertUserId?: string | null;
  expertName: string;
  learnerName: string;
  planTitle: string;
  appointmentType: string;
  startsAt: Date;
  joinUrl?: string;
  dashboardUrl: string;
}

export function reminderSpec(
  args: AppointmentReminderEmailArgs,
): RecipientEmailSpec {
  const type = humanType(args.appointmentType);
  const collabSet = new Set(args.collaboratorUserIds ?? []);
  const hosts = (id: string) => id === args.expertUserId || collabSet.has(id);
  const isHostOrCollaborator = (r: EmailRecipient) => hosts(r.userId);
  // Only the day-before reminder is service mail, and only for the attendees.
  const attendees =
    args.windowLabel === "24h" ? args.userIds.filter((id) => !hosts(id)) : [];
  const resolvedJoinUrl = args.joinUrl ? absolute(args.joinUrl) : undefined;
  const resolvedDashboardUrl = absolute(args.dashboardUrl);
  const windowText = WINDOW_WORDS[args.windowLabel];
  return {
    emailType: APPOINTMENT_REMINDER_EMAIL_TYPE,
    category: "APPOINTMENTS",
    ...serviceSpec(attendees),
    entityRef: appointmentReminderEntityRef(
      args.occurrenceId,
      args.startsAt,
      args.windowLabel,
    ),
    subject: () => `Reminder: your ${type} is coming up`,
    render: (r) => {
      const startsAtText = whenText(args.startsAt, r.zone);
      if (isHostOrCollaborator(r)) {
        return React.createElement(
          EmailLayout,
          {
            preview: `Upcoming ${type} to host: ${args.planTitle} (${startsAtText})`,
            unsubscribeUrl: r.unsubscribeUrl,
          },
          React.createElement(
            React.Fragment,
            null,
            React.createElement(
              Text,
              { style: heading },
              "You have an upcoming session to host",
            ),
            React.createElement(Text, { style: paragraph }, `Hi ${greet(r)},`),
            React.createElement(
              Text,
              { style: paragraph },
              `Your ${type} session for `,
              React.createElement("strong", null, args.planTitle),
              ` starts ${windowText}, on `,
              React.createElement("strong", null, startsAtText),
              ".",
            ),
            React.createElement(
              Text,
              { style: paragraph },
              resolvedJoinUrl
                ? "The meeting room is open from your dashboard and from the button below."
                : "The join link appears on your dashboard shortly before the session starts.",
            ),
            React.createElement(
              Section,
              { style: buttonContainer },
              React.createElement(
                Button,
                {
                  style: button,
                  href: resolvedJoinUrl ?? resolvedDashboardUrl,
                },
                resolvedJoinUrl ? "Join session" : "View session",
              ),
            ),
          ),
        );
      }
      return React.createElement(AppointmentReminderEmail, {
        recipientName: greet(r),
        otherPartyName: args.expertName,
        planTitle: args.planTitle,
        appointmentType: type,
        startsAtText,
        windowLabel: windowText,
        joinUrl: resolvedJoinUrl,
        dashboardUrl: resolvedDashboardUrl,
        unsubscribeUrl: r.unsubscribeUrl,
      });
    },
  };
}

export const sendAppointmentReminderEmail =
  defineBudgetedEmailSender<AppointmentReminderEmailArgs>((args) => ({
    userIds: args.userIds,
    spec: reminderSpec(args),
  }));

// ── New booking request ─────────────────────────────────────────────────────

export interface NewBookingRequestEmailArgs {
  requestId: string;
  expertUserId: string;
  expertName: string;
  learnerName: string;
  planTitle: string;
  appointmentType: string;
  requestedAt?: Date | null;
  respondBy?: Date | null;
  reviewUrl: string;
}

function buildNewBookingRequestEmail(args: NewBookingRequestEmailArgs): {
  userIds: string[];
  spec: RecipientEmailSpec;
} {
  const type = humanType(args.appointmentType);
  return {
    userIds: [args.expertUserId],
    spec: {
      emailType: "NEW_BOOKING_REQUEST",
      category: "APPOINTMENTS",
      entityRef: `request:${args.requestId}`,
      subject: () => `${args.learnerName} requested a ${type} with you`,
      render: (r) =>
        React.createElement(NewBookingRequestEmail, {
          expertName: greet(r),
          learnerName: args.learnerName,
          planTitle: args.planTitle,
          appointmentType: type,
          requestedAtText: args.requestedAt
            ? whenText(args.requestedAt, r.zone)
            : undefined,
          respondByText: args.respondBy
            ? whenText(args.respondBy, r.zone)
            : undefined,
          reviewUrl: absolute(args.reviewUrl),
          unsubscribeUrl: r.unsubscribeUrl,
        }),
    },
  };
}

export const sendNewBookingRequestEmail =
  defineBudgetedEmailSender<NewBookingRequestEmailArgs>(
    buildNewBookingRequestEmail,
  );

export const stageNewBookingRequestEmail =
  defineLifecycleStager<NewBookingRequestEmailArgs>(
    buildNewBookingRequestEmail,
  );

/** Renders the new-request notice outside any transaction; `screenPreparedEmails` reads its verdicts before staging. */
export function prepareNewBookingRequestEmail(
  args: NewBookingRequestEmailArgs,
): Promise<PreparedRecipientEmails> {
  const { userIds, spec } = buildNewBookingRequestEmail(args);
  return prepareSpecEmails(spec, userIds);
}

// ── Unscheduled-subscription nudge ─────────────────────────────────────────

export interface UnscheduledMentorshipNudgeEmailArgs {
  mentorshipId: string;
  expertUserId: string;
  learnerName: string;
  planTitle: string;
  nudgeHours: number;
  /** When the buyer is refunded in full if cycle 1 is still unplaced. */
  refundAt: Date;
  timingsUrl: string;
}

export const MENTORSHIP_UNSCHEDULED_NUDGE_EMAIL_TYPE =
  "MENTORSHIP_UNSCHEDULED_NUDGE";

export function unscheduledNudgeEntityRef(
  mentorshipId: string,
  nudgeHours: number,
): string {
  return `mentorship:${mentorshipId}:h${nudgeHours}`;
}

function unscheduledNudgeSpec(
  args: UnscheduledMentorshipNudgeEmailArgs,
): RecipientEmailSpec {
  return {
    emailType: MENTORSHIP_UNSCHEDULED_NUDGE_EMAIL_TYPE,
    category: "APPOINTMENTS",
    entityRef: unscheduledNudgeEntityRef(args.mentorshipId, args.nudgeHours),
    subject: () =>
      `${args.learnerName}'s mentorship is waiting for session times`,
    render: (r) =>
      React.createElement(NewBookingRequestEmail, {
        expertName: greet(r),
        learnerName: args.learnerName,
        planTitle: args.planTitle,
        appointmentType: "mentorship",
        reviewUrl: absolute(args.timingsUrl),
        unsubscribeUrl: r.unsubscribeUrl,
        nudgeHours: args.nudgeHours,
        refundAtText: whenText(args.refundAt, r.zone),
      }),
  };
}

/** A sweep's deadline email claim lasts past the deadline it announces. */
const DEADLINE_EMAIL_CLAIM_MS = 7 * 24 * 60 * 60 * 1000;

/** Stages the nudge once per stage; the claim commits with the row. */
export function stageUnscheduledMentorshipNudgeEmail(
  args: UnscheduledMentorshipNudgeEmailArgs,
) {
  const entityRef = unscheduledNudgeEntityRef(
    args.mentorshipId,
    args.nudgeHours,
  );
  return stageSpecOncePerRecipientQuietly(
    unscheduledNudgeSpec(args),
    [args.expertUserId],
    {
      scope: MENTORSHIP_UNSCHEDULED_NUDGE_EMAIL_TYPE,
      key: (userId) => `${entityRef}:${userId}`,
      ttlMs: DEADLINE_EMAIL_CLAIM_MS,
    },
  );
}

// ── Request about to lapse ──────────────────────────────────────────────────

export interface RequestExpiringEmailArgs {
  consultationId: string;
  expertUserId: string;
  learnerName: string;
  planTitle: string;
  expiresAt: Date;
  reviewUrl: string;
}

export const REQUEST_EXPIRING_EMAIL_TYPE = "REQUEST_EXPIRING_SOON";

/** One alert per request: the guard and the sender share this entityRef. */
export function requestExpiringEntityRef(consultationId: string): string {
  return `request:${consultationId}:expiring`;
}

function requestExpiringSpec(
  args: RequestExpiringEmailArgs,
): RecipientEmailSpec {
  return {
    emailType: REQUEST_EXPIRING_EMAIL_TYPE,
    category: "APPOINTMENTS",
    entityRef: requestExpiringEntityRef(args.consultationId),
    subject: (r) =>
      `${args.learnerName}'s request lapses at ${whenText(args.expiresAt, r.zone)}`,
    render: (r) =>
      React.createElement(NewBookingRequestEmail, {
        expertName: greet(r),
        learnerName: args.learnerName,
        planTitle: args.planTitle,
        appointmentType: "consultation",
        reviewUrl: absolute(args.reviewUrl),
        unsubscribeUrl: r.unsubscribeUrl,
        expiresAtText: whenText(args.expiresAt, r.zone),
      }),
  };
}

/** Stages the alert once per request; the claim commits with the row. */
export function stageRequestExpiringEmail(args: RequestExpiringEmailArgs) {
  const entityRef = requestExpiringEntityRef(args.consultationId);
  return stageSpecOncePerRecipientQuietly(
    requestExpiringSpec(args),
    [args.expertUserId],
    {
      scope: REQUEST_EXPIRING_EMAIL_TYPE,
      key: (userId) => `${entityRef}:${userId}`,
      ttlMs: DEADLINE_EMAIL_CLAIM_MS,
    },
  );
}

export interface UnplacedWeekNudgeEmailArgs {
  expertProfileId: string;
  expertUserId: string;
  /** The expert's local day: one reminder per expert per day. */
  localDay: string;
  weeks: {
    learnerName: string;
    planTitle: string;
    number: number;
    count: number;
    sessions: number;
    range: string;
    url: string;
  }[];
}

export const MENTORSHIP_WEEK_NUDGE_EMAIL_TYPE = "MENTORSHIP_WEEK_NUDGE";

export function unplacedWeekNudgeEntityRef(
  expertProfileId: string,
  localDay: string,
): string {
  return `expert:${expertProfileId}:weeks:${localDay}`;
}

export const sendUnplacedWeekNudgeEmail =
  defineBudgetedEmailSender<UnplacedWeekNudgeEmailArgs>((args) => ({
    userIds: [args.expertUserId],
    spec: {
      emailType: MENTORSHIP_WEEK_NUDGE_EMAIL_TYPE,
      category: "APPOINTMENTS",
      entityRef: unplacedWeekNudgeEntityRef(
        args.expertProfileId,
        args.localDay,
      ),
      subject: () =>
        args.weeks.length === 1
          ? `${args.weeks[0].learnerName}'s week ${args.weeks[0].number} needs session times`
          : `${args.weeks.length} plans need session times this week`,
      render: (r) =>
        React.createElement(UnplacedWeeksEmail, {
          expertName: greet(r),
          weeks: args.weeks.map((w) => ({ ...w, url: absolute(w.url) })),
          unsubscribeUrl: r.unsubscribeUrl,
        }),
    },
  }));

// ── Class dates low ─────────────────────────────────────────────────────────

export interface ClassDatesLowEmailArgs {
  expertUserId: string;
  localDay: string;
  classes: { title: string; line: string; url: string }[];
}

/** Stages the host's reminder that sold classes are running out of dates. */
export function stageClassDatesLowEmail(
  tx: Tx,
  args: ClassDatesLowEmailArgs,
): Promise<StagedRecipientEmail[]> {
  return stageBuiltSpec(
    tx,
    ({ expertUserId, localDay, classes }: ClassDatesLowEmailArgs) => ({
      userIds: [expertUserId],
      spec: {
        emailType: "CLASS_DATES_LOW",
        category: "APPOINTMENTS",
        entityRef: `expert:${expertUserId}:class-dates:${localDay}`,
        subject: () =>
          classes.length === 1
            ? `${classes[0].title} needs more dates`
            : `${classes.length} of your classes need more dates`,
        render: (r) =>
          React.createElement(ClassDatesLowEmail, {
            expertName: greet(r),
            classes: classes.map((c) => ({ ...c, url: absolute(c.url) })),
            unsubscribeUrl: r.unsubscribeUrl,
          }),
      },
    }),
    args,
  );
}

// ── A mentorship nobody can buy ─────────────────────────────────────────────

export interface MentorshipNoFreeTimeEmailArgs {
  expertUserId: string;
  /** The bell's own words, its last line being the button. */
  subject: string;
  line: string;
  actionLabel: string;
  href: string;
}

const buildMentorshipNoFreeTimeEmail = (
  args: MentorshipNoFreeTimeEmailArgs,
) => ({
  userIds: [args.expertUserId],
  spec: {
    emailType: "MENTORSHIP_NO_FREE_TIME",
    category: "APPOINTMENTS" as const,
    entityRef: `expert:${args.expertUserId}:no-free-time`,
    subject: () => args.subject,
    render: (r: EmailRecipient) =>
      React.createElement(SessionOutcomeNoticeEmail, {
        recipientName: greet(r),
        subject: args.subject,
        lines: [args.line],
        actionLabel: args.actionLabel,
        actionHref: absolute(args.href),
        unsubscribeUrl: r.unsubscribeUrl,
      }),
  },
});

/** Renders the notice before the transaction that claims it. */
export const prepareMentorshipNoFreeTimeEmail = (
  args: MentorshipNoFreeTimeEmailArgs,
) => prepareBuiltSpec(buildMentorshipNoFreeTimeEmail, args);

/** Stages it beside its bell; an email that did not render stages nothing. */
export const stageMentorshipNoFreeTimeEmail = (
  tx: StagingTx,
  args: MentorshipNoFreeTimeEmailArgs,
  pre: PreparedSpecEmails,
) => stageBuiltSpec(tx, buildMentorshipNoFreeTimeEmail, args, pre);

// ── Class dates added ───────────────────────────────────────────────────────

export interface ClassDatesAddedEmailArgs {
  appointmentId: string;
  userIds: string[];
  planTitle: string;
  dates: readonly Date[];
  /** The new dates these learners already have another booking on. */
  clashes: readonly Date[];
  /** The new dates on a day the class had not promised. */
  outsideDays: readonly Date[];
  /** Until when such a session may be given back; absent when there is no money to return. */
  giveBackBy?: Date;
  dashboardUrl: string;
}

/** Staged with the new dates; a learner's render failure rolls them back. */
export const stageClassDatesAddedEmails =
  defineRequiredLifecycleStager<ClassDatesAddedEmailArgs>((args) => ({
    userIds: args.userIds,
    spec: {
      emailType: "CLASS_DATES_ADDED",
      category: "APPOINTMENTS",
      ...serviceSpec(args.userIds),
      entityRef: `appointment:${args.appointmentId}`,
      subject: () => `New dates for ${args.planTitle}`,
      render: (r) =>
        React.createElement(ClassDatesAddedEmail, {
          recipientName: greet(r),
          planTitle: args.planTitle,
          dates: args.dates.map((date) => ({
            text: whenText(date, r.zone),
            clash: args.clashes.some((c) => c.getTime() === date.getTime()),
            outsideDays: args.outsideDays.some(
              (d) => d.getTime() === date.getTime(),
            ),
          })),
          giveBackByText: args.giveBackBy
            ? whenText(args.giveBackBy, r.zone)
            : undefined,
          calendarUrl: calendarFileUrl(args.appointmentId, r.userId),
          dashboardUrl: absolute(args.dashboardUrl),
          unsubscribeUrl: r.unsubscribeUrl,
        }),
    },
  }));

// ── Trial scheduled ─────────────────────────────────────────────────────────

export interface TrialScheduledEmailArgs {
  trialId: string;
  learnerUserId: string;
  expertUserId: string;
  learnerName: string;
  expertName: string;
  planTitle: string;
  startsAt: Date;
  awaitingPayment: boolean;
  dashboardUrl: string;
  paymentUrl?: string | null;
}

function buildTrialScheduledEmail(args: TrialScheduledEmailArgs): {
  userIds: string[];
  spec: RecipientEmailSpec;
} {
  const role = (r: EmailRecipient) =>
    r.userId === args.learnerUserId ? "learner" : "expert";
  const state = args.awaitingPayment
    ? "held until payment completes"
    : "confirmed";
  return {
    userIds: [args.learnerUserId, args.expertUserId],
    spec: {
      emailType: "TRIAL_SESSION_SCHEDULED",
      category: "TRIALS",
      ...serviceSpec([args.learnerUserId]),
      entityRef: `trial:${args.trialId}`,
      subject: (r) =>
        role(r) === "learner"
          ? `Your free trial with ${args.expertName} is ${state}`
          : `Trial with ${args.learnerName} is ${state}`,
      render: (r) =>
        React.createElement(TrialScheduledEmail, {
          role: role(r),
          recipientName: greet(r),
          otherPartyName:
            role(r) === "learner" ? args.expertName : args.learnerName,
          planTitle: args.planTitle,
          startsAtText: whenText(args.startsAt, r.zone),
          awaitingPayment: args.awaitingPayment,
          dashboardUrl: absolute(
            role(r) === "learner" && args.paymentUrl
              ? args.paymentUrl
              : args.dashboardUrl,
          ),
          unsubscribeUrl: r.unsubscribeUrl,
        }),
    },
  };
}

/** Renders the scheduled notice outside any transaction; `screenPreparedEmails` reads its verdicts before staging. */
export function prepareTrialScheduledEmail(
  args: TrialScheduledEmailArgs,
): Promise<PreparedRecipientEmails> {
  const { userIds, spec } = buildTrialScheduledEmail(args);
  return prepareSpecEmails(spec, userIds);
}

// ── Window opened ───────────────────────────────────────────────────────────

export const WINDOW_OPENED_EMAIL_TYPE = "WINDOW_OPENED";

export async function stageWindowOpenedEmail(
  tx: Tx,
  args: {
    interestId: string;
    userId: string;
    expertName: string;
    windowStart: Date;
    bookUrl: string;
  },
): Promise<StagedRecipientEmail[]> {
  return stageSpecGuarded(
    {
      emailType: WINDOW_OPENED_EMAIL_TYPE,
      category: "APPOINTMENTS",
      entityRef: `window-opened:${args.interestId}`,
      subject: () => `A time with ${args.expertName} just opened`,
      render: (r) =>
        React.createElement(WindowOpenedEmail, {
          recipientName: greet(r),
          expertName: args.expertName,
          windowText: whenText(args.windowStart, r.zone),
          bookUrl: absolute(args.bookUrl),
          unsubscribeUrl: r.unsubscribeUrl,
        }),
    },
    [args.userId],
    tx,
  );
}

// ── Event seat opened ───────────────────────────────────────────────────────

export const EVENT_SEAT_OPENED_EMAIL_TYPE = "EVENT_SEAT_OPENED";

export interface EventSeatOpenedEmailArgs {
  appointmentId: string;
  userIds: string[];
  planTitle: string;
  kind: "WEBINAR" | "CLASS";
  startsAt: Date | null;
  checkoutUrl: string;
  /** The class was published without times and now has them all. */
  datesSet?: true;
}

/** Renders and stages one email per waiter in `tx`, with the flip that says they were told; a render failure stages nothing for that waiter. */
export function stageEventSeatOpenedEmails(
  tx: StagingTx,
  args: EventSeatOpenedEmailArgs,
): Promise<StagedRecipientEmail[]> {
  const startsAt = args.startsAt;
  return stageSpecGuarded(
    {
      emailType: EVENT_SEAT_OPENED_EMAIL_TYPE,
      category: "APPOINTMENTS",
      entityRef: `appointment:${args.appointmentId}`,
      subject: () =>
        args.datesSet
          ? `The dates are set for ${args.planTitle}`
          : `A seat just opened in ${args.planTitle}`,
      render: (r) =>
        React.createElement(EventSeatOpenedEmail, {
          recipientName: greet(r),
          planTitle: args.planTitle,
          eventLabel: args.kind === "CLASS" ? "class" : "webinar",
          startsText: startsAt ? whenText(startsAt, r.zone) : null,
          checkoutUrl: absolute(args.checkoutUrl),
          datesSet: args.datesSet,
          unsubscribeUrl: r.unsubscribeUrl,
        }),
    },
    args.userIds,
    tx,
  );
}

// ── Class session & outcome notices ─────────────────────────────────────────

export type EmailTimestampInput = Date | string | null;

export interface ClassSessionLifecycleEmailArgs {
  appointmentId: string;
  userIds: string[];
  /** The learners or seat holders, for whom the notice is service mail. */
  attendeeUserIds: readonly (string | null | undefined)[];
  kind: ClassSessionEmailKind;
  planTitle: string;
  expertName?: string;
  appointmentType?: string;
  startsAt?: EmailTimestampInput;
  makeUpBy?: EmailTimestampInput;
  amountPaise?: number;
  currency?: string;
  missedCount?: number;
  voided?: boolean;
  endedEarlyText?: string;
  recordingUrl?: string | null;
  dashboardUrl: string;
}

function buildClassSessionEmail(args: ClassSessionLifecycleEmailArgs): {
  userIds: string[];
  spec: RecipientEmailSpec;
} {
  const amountText =
    typeof args.amountPaise === "number"
      ? money(args.amountPaise, args.currency ?? "INR")
      : undefined;
  return {
    userIds: args.userIds,
    spec: {
      emailType: `CLASS_SESSION_${args.kind}`,
      category: "APPOINTMENTS",
      ...serviceSpec(args.attendeeUserIds),
      entityRef: `appointment:${args.appointmentId}`,
      subject: () =>
        classSessionSubject({
          kind: args.kind,
          planTitle: args.planTitle,
          voided: args.voided,
          appointmentType: args.appointmentType,
          endedEarlyText: args.endedEarlyText,
        }),
      render: (r) =>
        React.createElement(ClassSessionEmail, {
          kind: args.kind,
          recipientName: greet(r),
          planTitle: args.planTitle,
          expertName: args.expertName,
          appointmentType: args.appointmentType,
          startsAtText: args.startsAt
            ? whenText(args.startsAt, r.zone)
            : undefined,
          makeUpByText: args.makeUpBy
            ? whenText(args.makeUpBy, r.zone)
            : undefined,
          amountText,
          missedCount: args.missedCount,
          voided: args.voided,
          endedEarlyText: args.endedEarlyText,
          recordingUrl: args.recordingUrl
            ? absolute(args.recordingUrl)
            : undefined,
          dashboardUrl: absolute(args.dashboardUrl),
          unsubscribeUrl: r.unsubscribeUrl,
        }),
    },
  };
}

/** Staged with the class session change it reports; a required seat's render failure rolls that change back. */
export const stageClassSessionEmails =
  defineRequiredLifecycleStager<ClassSessionLifecycleEmailArgs>(
    buildClassSessionEmail,
  );

/** Renders a class session email before the transaction that stages it. */
export const prepareClassSessionEmails =
  defineLifecyclePreparer<ClassSessionLifecycleEmailArgs>(
    buildClassSessionEmail,
  );

export interface ClassExitAvailableEmailArgs {
  appointmentId: string;
  userIds: string[];
  planTitle: string;
  missedCount?: number;
  dashboardUrl: string;
}

function buildClassExitAvailableEmail(args: ClassExitAvailableEmailArgs) {
  // Only seat holders hold an exit right, so every recipient is an attendee.
  return buildClassSessionEmail({
    ...args,
    attendeeUserIds: args.userIds,
    kind: "EXIT_AVAILABLE",
  });
}

/** Staged with the miss that trips the exit right; a seat's render failure rolls that miss back. */
export const stageClassExitAvailableEmails =
  defineRequiredLifecycleStager<ClassExitAvailableEmailArgs>(
    buildClassExitAvailableEmail,
  );

export interface SessionOutcomeEmailArgs {
  appointmentId: string;
  userIds: string[];
  outcome: "MISSED_RECORDING";
  planTitle: string;
  startsAt?: EmailTimestampInput;
  recordingUrl?: string | null;
  dashboardUrl: string;
}

function buildSessionOutcomeEmail(args: SessionOutcomeEmailArgs) {
  // Only the absent seat holders are told, so every recipient is an attendee.
  return buildClassSessionEmail({
    appointmentId: args.appointmentId,
    userIds: args.userIds,
    attendeeUserIds: args.userIds,
    kind: args.outcome,
    planTitle: args.planTitle,
    startsAt: args.startsAt,
    recordingUrl: args.recordingUrl ? absolute(args.recordingUrl) : undefined,
    dashboardUrl: absolute(args.dashboardUrl),
  });
}

/** Renders a session outcome email before the transaction that stages it. */
export const prepareSessionOutcomeEmail =
  defineLifecyclePreparer<SessionOutcomeEmailArgs>(buildSessionOutcomeEmail);

/** Staged with the verdict; a seat's render failure rolls the verdict back. */
export const stageSessionOutcomeEmails =
  defineRequiredLifecycleStager<SessionOutcomeEmailArgs>(
    buildSessionOutcomeEmail,
  );

export interface SessionOutcomeNoticeEmailArgs {
  emailType: "SESSION_OUTCOME_PROPOSED" | "SESSION_OUTCOME_REVIEWED";
  appointmentId: string;
  userIds: string[];
  /** One recipient's words and link, built in their own zone. */
  noticeFor: (
    userId: string,
    zone: string,
  ) => { copy: NoticeCopy; href: string };
}

/**
 * Renders and screens a session-outcome notice before the verdict's transaction
 * stages it. A render failure for any recipient the email may reach throws, with
 * no per-row Sentry event, so the caller defers the write and reports once.
 */
export async function prepareSessionOutcomeNoticeEmails(
  args: SessionOutcomeNoticeEmailArgs,
): Promise<ScreenedRecipientEmails> {
  const spec: RecipientEmailSpec = {
    emailType: args.emailType,
    category: "APPOINTMENTS",
    entityRef: `appointment:${args.appointmentId}`,
    subject: (r) => args.noticeFor(r.userId, r.zone).copy.subject,
    render: (r) => {
      const { copy, href } = args.noticeFor(r.userId, r.zone);
      return React.createElement(SessionOutcomeNoticeEmail, {
        recipientName: greet(r),
        subject: copy.subject,
        lines: copy.lines,
        actionLabel: copy.actionLabel,
        actionHref: absolute(href),
        unsubscribeUrl: r.unsubscribeUrl,
      });
    },
  };
  const recipients = await loadEmailRecipients(args.userIds, spec.category);
  const prepared = await prepareRecipientEmails(
    {
      recipients,
      emailType: spec.emailType,
      from: SENDERS.notifications,
      subject: spec.subject,
      render: spec.render,
      entityRef: spec.entityRef,
    },
    { reportToSentry: false },
  );
  if (prepared.failed > 0) {
    throw new Error(
      `${spec.emailType}: ${prepared.failed} of ${recipients.length} email(s) failed to render`,
    );
  }
  return screenPreparedEmails(prepared);
}

export interface PlanSessionNoticeEmailArgs {
  emailType:
    "PLAN_SESSION_DROPPED" | "PLAN_SESSION_MISSED" | "TRIAL_WITHOUT_A_TIME";
  appointmentId: string;
  userIds: string[];
  /** RELEASED: a new time was only asked for; the session keeps its own until one is set. */
  keepsTime?: boolean;
  /** Recipients the other party's change makes this a required notice for. */
  requiredFor?: readonly string[];
  /** One recipient's words and link, built in their own zone. */
  noticeFor: (
    userId: string,
    zone: string,
  ) => { copy: NoticeCopy; href: string };
}

function buildPlanSessionNoticeEmail(args: PlanSessionNoticeEmailArgs): {
  userIds: string[];
  spec: RecipientEmailSpec;
} {
  return {
    userIds: args.userIds,
    spec: {
      emailType: args.emailType,
      category: "APPOINTMENTS",
      requiredFor: args.requiredFor,
      traceRenderFailure: isRequired(args.requiredFor),
      entityRef: `appointment:${args.appointmentId}`,
      subject: (r) => args.noticeFor(r.userId, r.zone).copy.subject,
      render: (r) => {
        const { copy, href } = args.noticeFor(r.userId, r.zone);
        return React.createElement(SessionOutcomeNoticeEmail, {
          recipientName: greet(r),
          subject: copy.subject,
          lines: copy.lines,
          actionLabel: copy.actionLabel,
          actionHref: absolute(href),
          unsubscribeUrl: r.unsubscribeUrl,
        });
      },
    },
  };
}

/** An expert's dropped or missed plan session, to both sides, staged on the writing transaction; the caller reports render failures once. */
export function stagePlanSessionNoticeEmail(
  tx: StagingTx,
  args: PlanSessionNoticeEmailArgs,
): Promise<{ staged: StagedRecipientEmail[]; renderFailures: number }> {
  const { userIds, spec } = buildPlanSessionNoticeEmail(args);
  return stageSpecQuietly(spec, userIds, tx);
}

export interface AppointmentCompletedEmailArgs {
  appointmentId: string;
  userIds: string[];
  /** Whose booking it is: the learner, for whom the notice is service mail. */
  attendeeUserIds: readonly (string | null | undefined)[];
  planTitle: string;
  appointmentType?: string;
  /** A class its host ended early: how many sessions ran and what comes back. */
  endedEarlyText?: string;
  dashboardUrl: string;
}

function buildAppointmentCompletedEmail(args: AppointmentCompletedEmailArgs) {
  return buildClassSessionEmail({
    appointmentId: args.appointmentId,
    userIds: args.userIds,
    attendeeUserIds: args.attendeeUserIds,
    kind: "COMPLETED",
    planTitle: args.planTitle,
    appointmentType: args.appointmentType,
    endedEarlyText: args.endedEarlyText,
    dashboardUrl: absolute(args.dashboardUrl),
  });
}

/** Staged with the completion; the learner's render failure rolls the completion back. */
export const stageAppointmentCompletedEmails =
  defineRequiredLifecycleStager<AppointmentCompletedEmailArgs>(
    buildAppointmentCompletedEmail,
  );

/** Renders a completion email before the completing transaction stages it. */
export const prepareAppointmentCompletedEmails =
  defineLifecyclePreparer<AppointmentCompletedEmailArgs>(
    buildAppointmentCompletedEmail,
  );

// ── Trial & Mentorship lifecycle ──────────────────────────────────────────

export interface TrialLifecycleEmailArgs {
  trialId: string;
  userIds: string[];
  kind: Extract<
    TrialAndMentorshipEmailKind,
    "TRIAL_COMPLETED" | "TRIAL_CANCELLED"
  >;
  planTitle: string;
  expertUserId?: string;
  learnerUserId?: string;
  expertName?: string;
  learnerName?: string;
  startsAt?: EmailTimestampInput;
  /** The learner, for whom the notice is service mail. */
  attendeeUserIds: readonly (string | null | undefined)[];
  /** Recipients a change someone else made makes this a required notice for. */
  requiredFor?: readonly string[];
  dashboardUrl: string;
}

function buildTrialLifecycleEmail(args: TrialLifecycleEmailArgs): {
  userIds: string[];
  spec: RecipientEmailSpec;
} {
  return {
    userIds: args.userIds,
    spec: {
      emailType: args.kind,
      category: "TRIALS",
      ...serviceSpec(args.attendeeUserIds, args.requiredFor),
      entityRef: `trial:${args.trialId}`,
      subject: () =>
        trialAndMentorshipSubject({
          kind: args.kind,
          planTitle: args.planTitle,
          learnerName: args.learnerName,
          expertName: args.expertName,
        }),
      render: (r) => {
        const isExpert =
          (args.expertUserId && r.userId === args.expertUserId) ||
          (!args.expertUserId &&
            Boolean(args.expertName && r.name?.trim() === args.expertName));
        return React.createElement(TrialAndMentorshipEmail, {
          kind: args.kind,
          recipientName: greet(r),
          recipientRole: isExpert ? "expert" : "learner",
          planTitle: args.planTitle,
          expertName: args.expertName,
          learnerName: args.learnerName,
          startsAtText: args.startsAt
            ? whenText(args.startsAt, r.zone)
            : undefined,
          dashboardUrl: absolute(args.dashboardUrl),
          unsubscribeUrl: r.unsubscribeUrl,
        });
      },
    },
  };
}

export const stageTrialLifecycleEmail =
  defineLifecycleStager<TrialLifecycleEmailArgs>(buildTrialLifecycleEmail);

/** {@link stageTrialLifecycleEmail} for a trial change that must not commit without the learner's required email. */
export const stageTrialLifecycleEmailOrAbort =
  defineRequiredLifecycleStager<TrialLifecycleEmailArgs>(
    buildTrialLifecycleEmail,
  );

/** Renders a trial lifecycle email before the transaction that stages it. */
export const prepareTrialLifecycleEmail =
  defineLifecyclePreparer<TrialLifecycleEmailArgs>(buildTrialLifecycleEmail);

export interface MentorshipLifecycleEmailArgs {
  mentorshipId: string;
  /** The subscriber, its only recipient: the notice is service mail for them. */
  userIds: string[];
  kind: Extract<
    TrialAndMentorshipEmailKind,
    "MENTORSHIP_STARTED" | "MENTORSHIP_RENEWED"
  >;
  planTitle: string;
  expertName?: string;
  nextBatch?: number;
  remainingSessions?: number;
  dashboardUrl: string;
}

function buildMentorshipLifecycleEmail(args: MentorshipLifecycleEmailArgs): {
  userIds: string[];
  spec: RecipientEmailSpec;
} {
  return {
    userIds: args.userIds,
    spec: {
      emailType: args.kind,
      category: "MENTORSHIPS",
      ...serviceSpec(args.userIds),
      entityRef: `mentorship:${args.mentorshipId}`,
      subject: () =>
        trialAndMentorshipSubject({
          kind: args.kind,
          planTitle: args.planTitle,
          expertName: args.expertName,
        }),
      render: (r) =>
        React.createElement(TrialAndMentorshipEmail, {
          kind: args.kind,
          recipientName: greet(r),
          planTitle: args.planTitle,
          expertName: args.expertName,
          nextBatch: args.nextBatch,
          remainingSessions: args.remainingSessions,
          dashboardUrl: absolute(args.dashboardUrl),
          unsubscribeUrl: r.unsubscribeUrl,
        }),
    },
  };
}

/** Stages a plan's start or cycle email in a change that must not commit without the subscriber's required copy. */
export const stageMentorshipLifecycleEmailOrAbort =
  defineRequiredLifecycleStager<MentorshipLifecycleEmailArgs>(
    buildMentorshipLifecycleEmail,
  );

/** Renders a plan's start email before the transaction that stages it. */
export const prepareMentorshipLifecycleEmail =
  defineLifecyclePreparer<MentorshipLifecycleEmailArgs>(
    buildMentorshipLifecycleEmail,
  );

// ── After a booking and near a mentorship's end ─────────────────────────────

export interface LearnerFollowUpEmailArgs {
  emailType: "REVIEW_REQUEST" | "MENTORSHIP_ENDING";
  entityRef: string;
  userId: string;
  copy: NoticeCopy;
  href: string;
}

/** Optional mail of the learner's own switches, at most once under `claim`; the job reports render failures once. */
export function stageLearnerFollowUpEmailOnce(
  args: LearnerFollowUpEmailArgs,
  claim: RecipientClaim,
): Promise<{ staged: StagedRecipientEmail[]; renderFailures: number }> {
  return stageSpecOncePerRecipientQuietly(
    {
      emailType: args.emailType,
      category:
        args.emailType === "REVIEW_REQUEST" ? "FEEDBACK" : "MENTORSHIPS",
      entityRef: args.entityRef,
      subject: () => args.copy.subject,
      render: (r) =>
        React.createElement(SessionOutcomeNoticeEmail, {
          recipientName: greet(r),
          subject: args.copy.subject,
          lines: args.copy.lines,
          actionLabel: args.copy.actionLabel,
          actionHref: absolute(args.href),
          unsubscribeUrl: r.unsubscribeUrl,
        }),
    },
    [args.userId],
    claim,
  );
}

// ── Shared documents & session recordings ───────────────────────────────────

export interface DocumentAndRecordingEmailArgs {
  entityId: string;
  userIds: string[];
  kind: DocumentAndRecordingEmailKind;
  actorName?: string;
  fileName?: string;
  versionNo?: number;
  reviewStatus?: string;
  reviewNotes?: string | null;
  appointmentType?: string;
  target?: string;
  reason?: string;
  expiresOn?: string;
  actionUrl?: string;
  dashboardUrl: string;
}

function buildDocumentAndRecordingEmail(args: DocumentAndRecordingEmailArgs): {
  userIds: string[];
  spec: RecipientEmailSpec;
} {
  const resolvedActionUrl = absolute(args.actionUrl ?? args.dashboardUrl);
  return {
    userIds: args.userIds,
    spec: {
      emailType: args.kind,
      category: "APPOINTMENTS",
      entityRef: `session-media:${args.entityId}`,
      subject: () =>
        documentAndRecordingSubject({
          kind: args.kind,
          fileName: args.fileName,
          appointmentType: args.appointmentType,
        }),
      render: (r) =>
        React.createElement(DocumentAndRecordingEmail, {
          kind: args.kind,
          recipientName: greet(r),
          actorName: args.actorName,
          fileName: args.fileName,
          versionNo: args.versionNo,
          reviewStatus: args.reviewStatus,
          reviewNotes: args.reviewNotes,
          appointmentType: args.appointmentType,
          target: args.target,
          reason: args.reason,
          expiresOn: args.expiresOn,
          dashboardUrl: resolvedActionUrl,
          unsubscribeUrl: r.unsubscribeUrl,
        }),
    },
  };
}

export const stageDocumentAndRecordingEmail =
  defineLifecycleStager<DocumentAndRecordingEmailArgs>(
    buildDocumentAndRecordingEmail,
  );

/** The before-the-transaction half of {@link stageDocumentAndRecordingEmail}. */
export const prepareDocumentAndRecordingEmail =
  defineLifecyclePreparer<DocumentAndRecordingEmailArgs>(
    buildDocumentAndRecordingEmail,
  );

/** Stages the notice at most once per recipient under `claim`. */
export function stageDocumentAndRecordingEmailOnce(
  args: DocumentAndRecordingEmailArgs,
  claim: RecipientClaim,
): Promise<StagedRecipientEmail[]> {
  const { userIds, spec } = buildDocumentAndRecordingEmail(args);
  return stageSpecOncePerRecipient(spec, userIds, claim);
}
