/**
 * Send Appointment Reminders - Core Logic
 *
 * Sends reminder notifications for upcoming appointments.
 * - 24-hour reminders: appointments starting in 23-25 hours
 * - 1-hour reminders: appointments starting in 45-75 minutes
 * - 15-minute reminders: appointments starting in 5-21 minutes
 * Group events remind paid seats only; unpaid HELD seats hear nothing.
 * The same run rings the hosts' daily seats-sold summary (lib/booking/seats-sold-summary.ts)
 * and reminds the host of a sold class whose dates run low (lib/booking/class-dates-low.ts).
 *
 * This module exports the core function.
 * It is imported by:
 * - lib/cron/cleanup-registry.ts (the /api/cleanup/[job] twin and the ticker)
 *
 * Schedule: Every 15 minutes
 */

import { NOT_DRAFT_EVENT } from "@/utils/scheduling-engine/occupancyPolicy";
import type { Prisma } from "@prisma/client";
import { withParentPlan } from "@/lib/booking/extra-sessions";
import prisma from "../../lib/prisma";
import type { PrismaLike } from "../../lib/prisma";
import { paidParticipant } from "@/lib/booking/participants";
import { remindClassDatesLow } from "@/lib/booking/class-dates-low";
import { sendSeatsSoldSummaries } from "@/lib/booking/seats-sold-summary";
import {
  notifyAppointmentReminder,
  notifyEventSeatsSold,
  type TriggerOptions,
} from "../../lib/novu/service";
import { attemptTrigger } from "../../lib/novu/outbox";
import { notificationScope } from "../../lib/novu/workflows";
import { appointmentItemHref } from "../../lib/novu/resolve-href";
import { planTitleOrSessionLabel } from "../../lib/novu/humanize";
import {
  APPOINTMENT_REMINDER_EMAIL_TYPE,
  attemptStaged,
  EMAIL_BUDGET_MS,
  reminderSpec,
  sendAppointmentReminderEmail,
} from "../../lib/email";
import {
  appointmentReminderEntityRef,
  parseReminderEntityRef,
  reminderEntityRefBounds,
  reminderKey,
  type ReminderWindowLabel,
} from "../../lib/notifications/reminder-key";
import {
  prepareSpecEmails,
  type StagingTx,
} from "../../lib/email/senders/shared";
import {
  screenPreparedEmails,
  stageScreenedEmails,
} from "../../lib/email/send-to-recipients";
import { reminderStillDue } from "../../lib/notifications/reminder-due";
import { withCronLock } from "@/lib/cron/with-cron-lock";
import { startDeadline, untilAborted } from "@/lib/cron/run-deadline";

// Reminder windows (in milliseconds)
const REMINDER_24H = {
  label: "24h" as const,
  minMs: 23 * 60 * 60 * 1000, // 23 hours
  maxMs: 25 * 60 * 60 * 1000, // 25 hours
};

const REMINDER_1H = {
  label: "1h" as const,
  minMs: 45 * 60 * 1000, // 45 minutes
  maxMs: 75 * 60 * 1000, // 75 minutes
};

// 16 minutes wide, so a 15-minute cadence with a tick up to a minute late always reaches each session.
const REMINDER_15M = {
  label: "15m" as const,
  minMs: 5 * 60 * 1000,
  maxMs: 21 * 60 * 1000,
};

/** Every reminder window; staged rows dedupe a session a second tick also reaches. */
export const REMINDER_WINDOWS = [REMINDER_24H, REMINDER_1H, REMINDER_15M];

export interface ReminderResult {
  success: boolean;
  reminders24h: number;
  reminders1h: number;
  reminders15m: number;
  seatsSoldSummaries: number;
  classDatesReminders: number;
  errors: string[];
  timestamp: string;
}

/** Sessions per page of a window when the caller sends no page size. */
const SESSIONS_PER_PAGE = 25;

const USER_BATCH_SELECT = {
  id: true,
  erasedAt: true,
  email: true,
  name: true,
  timezone: true,
  notificationPreferences: {
    select: {
      allNotifications: true,
      inAppEnabled: true,
      emailEnabled: true,
      appointmentReminders: true,
      paymentNotifications: true,
      mentorshipAlerts: true,
      trialNotifications: true,
      supportUpdates: true,
      feedbackAlerts: true,
      orgBillingAlerts: true,
      orgMembershipAlerts: true,
      orgProgramAlerts: true,
    },
  },
} as const;

type UpcomingOccurrence = Awaited<
  ReturnType<typeof queryUpcomingOccurrences>
>[number];

interface PreparedSlotReminder {
  slotId: string;
  startsAt: Date;
  appointmentId: string;
  organizationId: string | null;
  appointmentType: string;
  planTitle: string;
  expertName: string;
  learnerName: string;
  expertUserId?: string;
  collabIds: string[];
  uniqueUserIds: string[];
}

interface PreloadedWindowContext {
  alreadyStaged: Set<string>;
  bellTx?: TriggerOptions["tx"];
  emailTx?: StagingTx;
}

/** Slack past one window-width so a late tick still finds the rows the previous
 * tick staged; the dedupe read itself is unbounded. */
const STAGED_LOOKBACK_MARGIN_MS = 20 * 60 * 1000;

/**
 * Sessions whose reminder for this window and start time is already staged,
 * so the cohort read skips them. A session still in the window was
 * staged at most one window-width ago, which bounds the read by `createdAt`.
 */
async function stagedReminderSessions(
  window: { label: ReminderWindowLabel; minMs: number; maxMs: number },
  now: number,
): Promise<Array<{ id: string; startsAtSeconds: number }>> {
  const rows = await prisma.emailOutbox.findMany({
    where: {
      emailType: APPOINTMENT_REMINDER_EMAIL_TYPE,
      createdAt: {
        gte: new Date(
          now - (window.maxMs - window.minMs) - STAGED_LOOKBACK_MARGIN_MS,
        ),
      },
      entityRef: reminderEntityRefBounds(window.label),
    },
    select: { entityRef: true },
  });
  // One row is staged per recipient, so a session's ref repeats; the WHERE needs it once.
  const sessions = new Map<string, { id: string; startsAtSeconds: number }>();
  for (const { entityRef } of rows) {
    const parsed = entityRef && parseReminderEntityRef(entityRef, window.label);
    if (entityRef && parsed) {
      sessions.set(entityRef, {
        id: parsed.occurrenceId,
        startsAtSeconds: parsed.startsAtSeconds,
      });
    }
  }
  return [...sessions.values()];
}

// Shared by the window read, the run's early return and the ticker's idle probe.
function reminderWindowWhere(windowStart: Date, windowEnd: Date) {
  return {
    startsAt: { gte: windowStart, lte: windowEnd },
    isTentative: false,
    completionStatus: "SCHEDULED" as const,
    appointment: NOT_DRAFT_EVENT,
  };
}

/** The plan and people of the two kinds of booking that may have extra sessions. */
const SOLD_PLAN_INCLUDE = {
  mentorship: {
    include: {
      mentorshipPlan: {
        select: {
          title: true,
          expertProfile: {
            select: { userId: true, user: { select: { name: true } } },
          },
        },
      },
      requestedBy: {
        select: { userId: true, user: { select: { name: true } } },
      },
    },
  },
  class: {
    include: {
      classPlan: {
        select: {
          title: true,
          expertProfile: {
            select: { userId: true, user: { select: { name: true } } },
          },
        },
      },
    },
  },
} satisfies Prisma.AppointmentInclude;

async function queryUpcomingOccurrences(
  windowStart: Date,
  windowEnd: Date,
  pageSize: number,
  staged: Array<{ id: string; startsAtSeconds: number }>,
  seenSlotIds: string[],
) {
  const sessions = await prisma.appointmentOccurrence.findMany({
    where: {
      ...(seenSlotIds.length > 0 ? { id: { notIn: seenSlotIds } } : {}),
      // A staged session that has since moved is not skipped: its new time is owed.
      ...(staged.length > 0
        ? {
            NOT: staged.map((s) => ({
              id: s.id,
              startsAt: {
                gte: new Date(s.startsAtSeconds * 1000),
                lt: new Date((s.startsAtSeconds + 1) * 1000),
              },
            })),
          }
        : {}),
      ...reminderWindowWhere(windowStart, windowEnd),
    },
    orderBy: { startsAt: "asc" },
    take: pageSize,
    include: {
      appointment: {
        include: {
          participants: {
            where: paidParticipant(),
            select: { userId: true },
          },
          consultation: {
            include: {
              consultationPlan: {
                select: {
                  title: true,
                  expertProfile: {
                    select: { userId: true, user: { select: { name: true } } },
                  },
                },
              },
              requestedBy: {
                select: { userId: true, user: { select: { name: true } } },
              },
            },
          },
          webinar: {
            include: {
              webinarPlan: {
                select: {
                  title: true,
                  expertProfile: {
                    select: { userId: true, user: { select: { name: true } } },
                  },
                },
              },
            },
          },
          ...SOLD_PLAN_INCLUDE,
          // An extra session reminds the paid seats of its class or mentorship.
          extraOf: {
            include: {
              participants: {
                where: paidParticipant(),
                select: { userId: true },
              },
              ...SOLD_PLAN_INCLUDE,
            },
          },
          trial: {
            select: {
              status: true,
              mentorshipPlan: {
                select: {
                  title: true,
                  expertProfile: {
                    select: { userId: true, user: { select: { name: true } } },
                  },
                },
              },
              learnerProfile: {
                select: { userId: true, user: { select: { name: true } } },
              },
            },
          },
        },
      },
    },
  });
  // An extra session reads as a session of its parent, with the parent's plan and paid seats.
  return sessions.map((session) => ({
    ...session,
    appointment: session.appointment.extraOf
      ? {
          ...withParentPlan(session.appointment),
          participants: session.appointment.extraOf.participants,
        }
      : session.appointment,
  }));
}

function appendUnique(map: Map<string, string[]>, key: string, value: string) {
  const existing = map.get(key);
  if (!existing) {
    map.set(key, [value]);
  } else if (!existing.includes(value)) {
    existing.push(value);
  }
}

// Single batch collaborator query for all webinar and class plans in the window.
async function batchLoadCollaborators(
  occurrences: UpcomingOccurrence[],
): Promise<Map<string, string[]>> {
  const webinarPlanIds = Array.from(
    new Set(
      occurrences.flatMap((slot) =>
        slot.appointment?.webinar?.webinarPlanId
          ? [slot.appointment.webinar.webinarPlanId]
          : [],
      ),
    ),
  );
  const classPlanIds = Array.from(
    new Set(
      occurrences.flatMap((slot) =>
        slot.appointment?.class?.classPlanId
          ? [slot.appointment.class.classPlanId]
          : [],
      ),
    ),
  );

  const byPlan = new Map<string, string[]>();
  if (webinarPlanIds.length === 0 && classPlanIds.length === 0) {
    return byPlan;
  }

  const planFilters = [
    ...(webinarPlanIds.length > 0
      ? [{ webinarPlanId: { in: webinarPlanIds } }]
      : []),
    ...(classPlanIds.length > 0 ? [{ classPlanId: { in: classPlanIds } }] : []),
  ];

  const rows = await prisma.collaborator.findMany({
    where: {
      OR: planFilters,
      status: "ACCEPTED",
      expertProfile: { deletedAt: null },
    },
    select: {
      webinarPlanId: true,
      classPlanId: true,
      expertProfile: { select: { userId: true } },
    },
  });

  for (const row of rows) {
    const userId = row.expertProfile.userId;
    if (row.webinarPlanId) {
      appendUnique(byPlan, `webinar:${row.webinarPlanId}`, userId);
    } else if (row.classPlanId) {
      appendUnique(byPlan, `class:${row.classPlanId}`, userId);
    } else {
      for (const id of webinarPlanIds)
        appendUnique(byPlan, `webinar:${id}`, userId);
      for (const id of classPlanIds)
        appendUnique(byPlan, `class:${id}`, userId);
    }
  }

  return byPlan;
}

function prepareSlotReminder(
  slot: UpcomingOccurrence,
  collaboratorsByPlan: Map<string, string[]>,
): PreparedSlotReminder | null {
  const apt = slot.appointment;
  if (!apt) return null;

  let appointmentType = "consultation";
  let planTitle = "";
  let expertName = "Expert";
  let learnerName = "Learner";
  let expertUserId: string | undefined;
  let collabIds: string[] = [];
  const userIds: string[] = [];

  if (apt.consultation) {
    appointmentType = "consultation";
    planTitle = apt.consultation.consultationPlan?.title ?? "Consultation";
    expertName =
      apt.consultation.consultationPlan?.expertProfile?.user?.name ?? "Expert";
    learnerName = apt.consultation.requestedBy?.user?.name ?? "Learner";
    const cId = apt.consultation.consultationPlan?.expertProfile?.userId;
    const eId = apt.consultation.requestedBy?.userId;
    expertUserId = cId;
    if (cId) userIds.push(cId);
    if (eId) userIds.push(eId);
  } else if (apt.mentorship) {
    appointmentType = "mentorship";
    planTitle = apt.mentorship.mentorshipPlan?.title ?? "Mentorship";
    expertName =
      apt.mentorship.mentorshipPlan?.expertProfile?.user?.name ?? "Expert";
    learnerName = apt.mentorship.requestedBy?.user?.name ?? "Learner";
    const cId = apt.mentorship.mentorshipPlan?.expertProfile?.userId;
    const eId = apt.mentorship.requestedBy?.userId;
    expertUserId = cId;
    if (cId) userIds.push(cId);
    if (eId) userIds.push(eId);
  } else if (apt.webinar) {
    appointmentType = "webinar";
    planTitle = apt.webinar.webinarPlan?.title ?? "Webinar";
    expertName = apt.webinar.webinarPlan?.expertProfile?.user?.name ?? "Expert";
    for (const seat of apt.participants) {
      userIds.push(seat.userId);
    }
    const hostId = apt.webinar.webinarPlan?.expertProfile?.userId;
    expertUserId = hostId;
    if (hostId) userIds.push(hostId);
    collabIds =
      collaboratorsByPlan.get(`webinar:${apt.webinar.webinarPlanId}`) ?? [];
    userIds.push(...collabIds);
  } else if (apt.class) {
    appointmentType = "class";
    planTitle = apt.class.classPlan?.title ?? "Class";
    expertName = apt.class.classPlan?.expertProfile?.user?.name ?? "Expert";
    for (const seat of apt.participants) {
      userIds.push(seat.userId);
    }
    const hostId = apt.class.classPlan?.expertProfile?.userId;
    expertUserId = hostId;
    if (hostId) userIds.push(hostId);
    collabIds = collaboratorsByPlan.get(`class:${apt.class.classPlanId}`) ?? [];
    userIds.push(...collabIds);
  } else if (apt.trial) {
    if (apt.trial.status !== "SCHEDULED") return null;
    appointmentType = "trial";
    planTitle = apt.trial.mentorshipPlan?.title ?? "Trial";
    expertName =
      apt.trial.mentorshipPlan?.expertProfile?.user?.name ?? "Expert";
    learnerName = apt.trial.learnerProfile?.user?.name ?? "Learner";
    const cId = apt.trial.mentorshipPlan?.expertProfile?.userId;
    const eId = apt.trial.learnerProfile?.userId;
    expertUserId = cId;
    if (cId) userIds.push(cId);
    if (eId) userIds.push(eId);
  }

  const uniqueUserIds = Array.from(new Set(userIds));
  if (uniqueUserIds.length === 0) return null;

  return {
    slotId: slot.id,
    startsAt: slot.startsAt,
    appointmentId: apt.id,
    organizationId: apt.organizationId,
    appointmentType,
    planTitle,
    expertName,
    learnerName,
    expertUserId,
    collabIds,
    uniqueUserIds,
  };
}

// Batch-loads staged reminder refs, participant user profiles/timezones/preferences, and email suppressions upfront.
async function preloadWindowContext(
  upcomingOccurrences: UpcomingOccurrence[],
  preparedSlots: PreparedSlotReminder[],
  windowLabel: ReminderWindowLabel,
): Promise<PreloadedWindowContext> {
  const entityRefs = upcomingOccurrences.map((slot) =>
    appointmentReminderEntityRef(slot.id, slot.startsAt, windowLabel),
  );

  const allUserIds = Array.from(
    new Set(preparedSlots.flatMap((item) => item.uniqueUserIds)),
  );

  const [stagedRows, preloadedUsers] = await Promise.all([
    prisma.emailOutbox.findMany({
      where: {
        emailType: APPOINTMENT_REMINDER_EMAIL_TYPE,
        entityRef: { in: entityRefs },
      },
      select: { entityRef: true },
    }),
    "user" in prisma && allUserIds.length > 0
      ? prisma.user.findMany({
          where: { id: { in: allUserIds } },
          select: USER_BATCH_SELECT,
        })
      : Promise.resolve([]),
  ]);

  const alreadyStaged = new Set(
    stagedRows
      .map((row) => row.entityRef)
      .filter((ref): ref is string => ref !== null),
  );

  if (!("user" in prisma)) {
    return { alreadyStaged };
  }

  const usersById = new Map(preloadedUsers.map((u) => [u.id, u]));
  const cachedUserDelegate = new Proxy(prisma.user, {
    get(target, prop, receiver) {
      if (prop === "findMany") {
        return async (args?: {
          where?: { id?: { in?: string[] } | string };
        }) => {
          const idFilter = args?.where?.id;
          if (!idFilter) return Array.from(usersById.values());
          if (typeof idFilter === "string") {
            const match = usersById.get(idFilter);
            return match ? [match] : [];
          }
          if (idFilter.in) {
            return idFilter.in.flatMap((id) => {
              const match = usersById.get(id);
              return match ? [match] : [];
            });
          }
          return Array.from(usersById.values());
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });

  const bellTx: TriggerOptions["tx"] = {
    user: cachedUserDelegate,
    orgMembership: prisma.orgMembership,
    notificationOutbox: prisma.notificationOutbox,
  };

  if (!("emailSuppression" in prisma)) {
    return { alreadyStaged, bellTx };
  }

  const normalizedEmails = Array.from(
    new Set(
      preloadedUsers
        .map((u) => u.email?.trim().toLowerCase())
        .filter((email): email is string => Boolean(email)),
    ),
  );

  const suppressions =
    normalizedEmails.length > 0
      ? await prisma.emailSuppression.findMany({
          where: { email: { in: normalizedEmails } },
        })
      : [];
  const suppressionsByEmail = new Map(
    suppressions.map((row) => [row.email.trim().toLowerCase(), row]),
  );

  const cachedSuppressionDelegate = new Proxy(prisma.emailSuppression, {
    get(target, prop, receiver) {
      if (prop === "findUnique") {
        return async (args: { where: { email?: string } }) => {
          const lookup = args.where.email?.trim().toLowerCase();
          return lookup ? (suppressionsByEmail.get(lookup) ?? null) : null;
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });

  const emailTx: StagingTx = {
    user: cachedUserDelegate,
    emailSuppression: cachedSuppressionDelegate,
    emailOutbox: prisma.emailOutbox,
  };

  return { alreadyStaged, bellTx, emailTx };
}

/**
 * One window, page after page until a page is short or the start deadline
 * passes. `unfinished` means the deadline passed with sessions still unread.
 */
async function sendRemindersForWindow(
  window: {
    label: ReminderWindowLabel;
    minMs: number;
    maxMs: number;
  },
  pageSize: number,
  pastDeadline: () => boolean,
): Promise<{ sent: number; errors: string[]; unfinished: boolean }> {
  const now = Date.now();
  const windowStart = new Date(now + window.minMs);
  const windowEnd = new Date(now + window.maxMs);
  const errors: string[] = [];
  let sent = 0;

  const staged = await stagedReminderSessions(window, now);
  // Every session a page of this run read: one that staged no email row, was
  // moved since the read or failed must not head the next page.
  const seen: string[] = [];
  let more = true;
  while (more && !pastDeadline()) {
    const page = await queryUpcomingOccurrences(
      windowStart,
      windowEnd,
      pageSize,
      staged,
      seen,
    );
    console.log(
      `Found ${page.length} slots in ${window.label} reminder window`,
    );
    const reminded = await remindPage(window.label, page, pastDeadline);
    sent += reminded.sent;
    errors.push(...reminded.errors);
    seen.push(...page.map((slot) => slot.id));
    more = reminded.cutShort || page.length >= pageSize;
  }

  if (more) warnWindowUnfinished(window.label);
  return { sent, errors, unfinished: more };
}

/** Stages and attempts one page's reminders; `cutShort` when the start deadline passed before its last session. */
async function remindPage(
  windowLabel: ReminderWindowLabel,
  upcomingOccurrences: UpcomingOccurrence[],
  pastDeadline: () => boolean,
): Promise<{ sent: number; errors: string[]; cutShort: boolean }> {
  const errors: string[] = [];
  let sent = 0;
  let cutShort = false;

  const collaboratorsByPlan = await batchLoadCollaborators(upcomingOccurrences);
  const preparedSlots = upcomingOccurrences
    .map((slot) => prepareSlotReminder(slot, collaboratorsByPlan))
    .filter((item): item is PreparedSlotReminder => item !== null);

  const { alreadyStaged, bellTx, emailTx } = await preloadWindowContext(
    upcomingOccurrences,
    preparedSlots,
    windowLabel,
  );

  // The required job lease serializes email staging; staged rows suppress replay
  // after a completed or interrupted run, and the bell has its own unique outbox key.
  for (const item of preparedSlots) {
    if (pastDeadline()) {
      cutShort = true;
      break;
    }
    const key = reminderKey(item.slotId, item.startsAt, windowLabel);
    const entityRef = appointmentReminderEntityRef(
      item.slotId,
      item.startsAt,
      windowLabel,
    );
    if (alreadyStaged.has(entityRef)) continue;
    const startsAtSeconds = Math.floor(item.startsAt.getTime() / 1000);

    try {
      const formattedPlanTitle = planTitleOrSessionLabel(
        item.planTitle,
        item.appointmentType,
      );
      const dashboardUrl = appointmentItemHref(item.appointmentId);
      const bellPayload = {
        ...notificationScope(item.organizationId),
        appointmentId: item.appointmentId,
        appointmentType: item.appointmentType,
        expertName: item.expertName,
        learnerName: item.learnerName,
        planTitle: formattedPlanTitle,
        dateTime: item.startsAt.toISOString(),
        dashboardUrl,
      };

      const emailArgs = {
        appointmentId: item.appointmentId,
        occurrenceId: item.slotId,
        userIds: item.uniqueUserIds,
        collaboratorUserIds: item.collabIds,
        windowLabel,
        expertUserId: item.expertUserId,
        expertName: item.expertName,
        learnerName: item.learnerName,
        planTitle: formattedPlanTitle,
        appointmentType: item.appointmentType,
        startsAt: item.startsAt,
        dashboardUrl,
      };

      if (bellTx && emailTx && reminderSpec) {
        const emails = await screenPreparedEmails(
          await prepareSpecEmails(
            reminderSpec(emailArgs),
            item.uniqueUserIds,
            emailTx,
          ),
        );
        const staged = await prisma.$transaction(async (tx) => {
          // A move or cancel that committed after the cohort read leaves this start unowed.
          if (!(await reminderStillDue(tx, item.slotId, startsAtSeconds))) {
            return null;
          }
          const bells = await notifyAppointmentReminder(
            item.uniqueUserIds,
            bellPayload,
            key,
            {
              tx: {
                user: bellTx.user,
                orgMembership: tx.orgMembership,
                notificationOutbox: tx.notificationOutbox,
              },
              entityRef,
            },
          );
          return {
            bells,
            emails: await stageScreenedEmails(tx, emails, entityRef),
          };
        });
        if (!staged) continue;
        const stagedRows = new Map(
          staged.bells
            .map((result) => result.staged)
            .filter((row): row is NonNullable<typeof row> => Boolean(row))
            .map((row) => [row.id, row] as const),
        );
        await Promise.all(
          [...stagedRows.values()].map((row) => attemptTrigger(row)),
        );
        await attemptStaged(
          staged.emails,
          APPOINTMENT_REMINDER_EMAIL_TYPE,
          EMAIL_BUDGET_MS.JOB,
        );
      } else {
        if (!(await reminderStillDue(prisma, item.slotId, startsAtSeconds))) {
          continue;
        }
        await notifyAppointmentReminder(item.uniqueUserIds, bellPayload, key, {
          entityRef,
        });
        await sendAppointmentReminderEmail(emailArgs, EMAIL_BUDGET_MS.JOB);
      }

      sent++;
    } catch (error) {
      errors.push(
        `Failed to send ${windowLabel} reminder for appointment ${item.appointmentId}: ${error instanceof Error ? error.message : "Unknown error"}`,
      );
    }
  }

  return { sent, errors, cutShort };
}

/**
 * The start deadline passed with sessions of this window still unread. The
 * next tick reaches a 24h session; a 1h or 15m one may have left its window.
 */
function warnWindowUnfinished(label: ReminderWindowLabel): void {
  console.warn(
    JSON.stringify({
      event: "appointment_reminders_window_unfinished",
      window: label,
      note:
        label === "24h"
          ? "the remainder is read on the next tick; the 24h window is 2 h wide"
          : `sessions this run did not reach may lose their ${label} reminder: the tick is 15 min, so there may be no further tick before the window closes`,
      timestamp: new Date().toISOString(),
    }),
  );
}

/**
 * Sends every reminder that is due. `pageSize` is one page of a window; each
 * window is read page after page until a page is short or `startedAt` +
 * SWEEP_START_DEADLINE_MS passes.
 */
export async function sendAppointmentReminders(opts?: {
  pageSize?: number;
  /** When the request began (ms epoch); defaults to this call. */
  startedAt?: number;
}): Promise<ReminderResult> {
  const pageSize =
    opts?.pageSize && opts.pageSize > 0
      ? Math.floor(opts.pageSize)
      : SESSIONS_PER_PAGE;
  const deadline = startDeadline(opts?.startedAt);
  return withCronLock(
    "send-appointment-reminders",
    { failMode: "closed" },
    ({ signal }) =>
      sendAppointmentRemindersUnlocked(
        pageSize,
        untilAborted(deadline, signal),
      ),
  );
}

/** One indexed read: is any live session inside a reminder window? */
export async function hasAppointmentReminderWork(
  db: PrismaLike,
  now: Date,
  outOfTime: () => boolean,
): Promise<boolean> {
  const at = now.getTime();
  const offsetWindowWhere = (window: { minMs: number; maxMs: number }) =>
    reminderWindowWhere(
      new Date(at + window.minMs),
      new Date(at + window.maxMs),
    );
  if (outOfTime()) return true;
  const found = await db.appointmentOccurrence.findFirst({
    where: {
      OR: [
        offsetWindowWhere(REMINDER_24H),
        offsetWindowWhere(REMINDER_1H),
        offsetWindowWhere(REMINDER_15M),
      ],
    },
    select: { id: true },
  });
  return found !== null;
}

async function sendAppointmentRemindersUnlocked(
  pageSize: number,
  pastDeadline: () => boolean,
): Promise<ReminderResult> {
  console.log("🔔 Starting appointment reminders scan...");
  console.log(`   Page size: ${pageSize} slot(s) per window`);

  const idle = { sent: 0, errors: [], unfinished: false };
  const [result24h, result1h, result15m] = (await hasAppointmentReminderWork(
    prisma,
    new Date(),
    () => false,
  ))
    ? await Promise.all([
        sendRemindersForWindow(REMINDER_24H, pageSize, pastDeadline),
        sendRemindersForWindow(REMINDER_1H, pageSize, pastDeadline),
        sendRemindersForWindow(REMINDER_15M, pageSize, pastDeadline),
      ])
    : [idle, idle, idle];

  // After the reminders, which are due now; a summary the run misses is the next one's.
  const summaries = await sendSeatsSoldSummaries({
    db: prisma,
    now: new Date(),
    ring: notifyEventSeatsSold,
    pastDeadline,
  }).catch((error: unknown) => ({
    sent: 0,
    errors: [`Seats-sold summaries stopped: ${error}`],
  }));

  const datesLow = await remindClassDatesLow({
    db: prisma,
    now: new Date(),
    inTx: (write) => prisma.$transaction(write, { timeout: 15_000 }),
    pastDeadline,
  }).catch((error: unknown) => ({
    sent: 0,
    errors: [`Class dates reminders stopped: ${error}`],
  }));

  const allErrors = [
    ...result24h.errors,
    ...result1h.errors,
    ...result15m.errors,
    ...summaries.errors,
    ...datesLow.errors,
  ];
  // An unfinished window is not a failed run: the sessions it did not reach
  // are still in the cohort for the next tick, and the warning names the window.
  const unfinished =
    result24h.unfinished || result1h.unfinished || result15m.unfinished;

  const result: ReminderResult = {
    success: allErrors.length === 0,
    reminders24h: result24h.sent,
    reminders1h: result1h.sent,
    reminders15m: result15m.sent,
    seatsSoldSummaries: summaries.sent,
    classDatesReminders: datesLow.sent,
    errors: allErrors,
    timestamp: new Date().toISOString(),
  };

  console.log(
    `📊 Reminders sent: ${result.reminders24h} (24h) + ${result.reminders1h} (1h) + ${result.reminders15m} (15m); ${result.seatsSoldSummaries} seats-sold summaries`,
  );
  if (unfinished) {
    console.log(
      "   ⚠️ The start deadline passed with a window unfinished (see appointment_reminders_window_unfinished).",
    );
  }

  if (allErrors.length > 0) {
    console.log("\n⚠️ Errors encountered:");
    allErrors.forEach((e) => console.log(`   - ${e}`));
  }

  return result;
}
