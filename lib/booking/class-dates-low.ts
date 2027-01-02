// The host's reminder that a sold class is running out of dates while sessions it sold have none.
// Once below 14 days, once below 7 and once with no date ahead, counted afresh when dates are added.
// One message a day lists every class due; daytime only, outside the host's quiet hours.

import { formatInTimeZone } from "date-fns-tz";
import type { Prisma } from "@prisma/client";
import { soldSessionCount } from "@/lib/appointments/class-progress";
import { isDeadOccurrence } from "@/lib/appointments/occurrences";
import { ACCOUNTED_SESSION } from "@/lib/booking/class-completion";
import { liveLearnerSeat, paidParticipant } from "@/lib/booking/participants";
import { stageClassDatesLowEmail } from "@/lib/email/senders/booking";
import {
  inWakingHours,
  usersInQuietHours,
} from "@/lib/notifications/quiet-hours";
import { DEFAULT_NOTIFICATION_TIMEZONE } from "@/lib/novu/humanize";
import { stageBell } from "@/lib/novu/stage-bell";
import { NOVU_WORKFLOWS, notificationScope } from "@/lib/novu/workflows";
import type { PrismaLike, Tx } from "@/lib/prisma";
import { formatDateLabel } from "@/lib/time/display";
import { resolveViewerZone } from "@/lib/time/viewer-zone";
import { getAppUrl } from "@/lib/url";

const DAY_MS = 24 * 60 * 60 * 1000;
/** Fewer days of dates than this ahead is a reminder of its own; 0 is no date ahead at all. */
export const DATES_LOW_DAYS = [14, 7, 0] as const;
const CLAIM_SCOPE = "class.dates-low";
/** How long a claim outlives the class, so a finished class is never asked about again. */
const CLAIM_KEPT_MS = 30 * DAY_MS;
const CLASSES_PER_RUN = 200;

const PLACED_AHEAD = {
  ...ACCOUNTED_SESSION,
  completionStatus: "SCHEDULED",
  hostCancelledAt: null,
} satisfies Prisma.AppointmentOccurrenceWhereInput;

/** Sold, running classes with no date 14 days out or later; the exact count of undated sessions follows. */
const runningLow = (now: Date) =>
  ({
    status: "SCHEDULED",
    deletedAt: null,
    schedulingPeriodEndsAt: { gt: now },
    classPlan: { expertProfile: { deletedAt: null } },
    appointment: {
      deletedAt: null,
      participants: { some: { role: "LEARNER", ...paidParticipant() } },
      occurrences: {
        none: {
          ...PLACED_AHEAD,
          startsAt: {
            gte: new Date(now.getTime() + DATES_LOW_DAYS[0] * DAY_MS),
          },
        },
      },
    },
  }) satisfies Prisma.ClassWhereInput;

const SELECT = {
  id: true,
  schedulingPeriodEndsAt: true,
  classPlan: {
    select: {
      title: true,
      expertProfile: {
        select: { id: true, user: { select: { id: true, timezone: true } } },
      },
    },
  },
  appointment: {
    select: {
      id: true,
      participants: {
        where: liveLearnerSeat(),
        select: { role: true, status: true, sessionsSold: true },
      },
      // Every row holds its session number, also a tentative or cancelled one.
      occurrences: {
        where: { deletedAt: null },
        select: {
          ordinal: true,
          isTentative: true,
          startsAt: true,
          completionStatus: true,
          hostCancelledAt: true,
        },
      },
    },
  },
} satisfies Prisma.ClassSelect;
type ClassRow = Prisma.ClassGetPayload<{ select: typeof SELECT }>;

/** Any class whose dates may run low; the job is idle without one. */
export async function hasClassDatesLowWork(
  db: Pick<PrismaLike, "class">,
  now: Date,
  outOfTime: () => boolean,
): Promise<boolean> {
  if (outOfTime()) return true;
  const row = await db.class.findFirst({
    where: runningLow(now),
    select: { id: true },
  });
  return row !== null;
}

export interface LowClass {
  title: string;
  /** The sessions its seats bought. */
  sold: number;
  undated: number;
  /** The last date ahead, or null when there is none. */
  lastDate: Date | null;
  url: string;
}
interface DueClass extends LowClass {
  /** One reminder: this class, at this stage, until its last date moves. */
  claimKey: string;
  claimExpiresAt: Date;
}

/** The reminder a class is due, or null when every session it sold has a date or enough dates are ahead. */
export function dueClassOf(row: ClassRow, now: Date): DueClass | null {
  const { appointment, classPlan } = row;
  const host = classPlan.expertProfile;
  if (!appointment || !host) return null;
  const { sold, undated } = soldSessionCount(
    appointment.participants,
    appointment.occurrences,
  );
  if (undated === 0) return null;
  // The dates it has, as ACCOUNTED_SESSION reads them.
  const placed = appointment.occurrences.filter(
    (o) => !o.isTentative && (!isDeadOccurrence(o) || o.hostCancelledAt),
  );
  const starts = placed.map((o) => o.startsAt.getTime());
  const last = Math.max(0, ...starts);
  const ahead = placed
    .filter(
      (o) =>
        o.completionStatus === "SCHEDULED" &&
        !o.hostCancelledAt &&
        o.startsAt > now,
    )
    .map((o) => o.startsAt.getTime());
  const lastAhead = ahead.length > 0 ? Math.max(...ahead) : null;
  const daysAhead = ((lastAhead ?? 0) - now.getTime()) / DAY_MS;
  // The lowest threshold passed; no date ahead is the last of them.
  const stage = DATES_LOW_DAYS.findLast((days) =>
    lastAhead === null ? days === 0 : daysAhead < days,
  );
  if (stage === undefined) return null;
  return {
    title: classPlan.title,
    sold,
    undated,
    lastDate: lastAhead ? new Date(lastAhead) : null,
    url: `${getAppUrl()}/dashboard/expert/${encodeURIComponent(host.id)}/appointments/${encodeURIComponent(appointment.id)}`,
    claimKey: `${row.id}:${stage}:${last}`,
    claimExpiresAt: new Date(
      (row.schedulingPeriodEndsAt ?? now).getTime() + CLAIM_KEPT_MS,
    ),
  };
}

const sessions = (n: number) => (n === 1 ? "1 session" : `${n} sessions`);

/** One class in a sentence, for the bell and the email alike. */
export function lowClassLine(c: LowClass, zone: string): string {
  const need = `${c.undated} of ${sessions(c.sold)} still ${c.undated === 1 ? "needs" : "need"} a date.`;
  return c.lastDate
    ? `${c.title} has dates until ${formatDateLabel(c.lastDate, { zone })}. ${need}`
    : `${c.title} has no date ahead. ${need}`;
}

interface Host {
  userId: string;
  zone: string;
  classes: DueClass[];
}

/** The day's message to one host and its claims, in one transaction: all of it or none. */
async function tellHost(tx: Tx, host: Host, now: Date): Promise<boolean> {
  const day = formatInTimeZone(now, host.zone, "yyyy-MM-dd");
  const claim = (key: string, expiresAt: Date) => ({
    scope: CLAIM_SCOPE,
    key,
    userId: host.userId,
    requestHash: key,
    completedAt: now,
    expiresAt,
  });
  const today = await tx.idempotencyRecord.createMany({
    data: claim(`day:${day}`, new Date(now.getTime() + 2 * DAY_MS)),
    skipDuplicates: true,
  });
  // Already written to today: a class that became due since waits for tomorrow.
  if (today.count === 0) return false;
  await tx.idempotencyRecord.createMany({
    data: host.classes.map((c) => claim(c.claimKey, c.claimExpiresAt)),
    skipDuplicates: true,
  });
  const lines = host.classes.map((c) => lowClassLine(c, host.zone));
  await stageBell(tx, {
    workflowId: NOVU_WORKFLOWS.CLASS_DATES_LOW,
    recipients: [host.userId],
    payload: {
      ...notificationScope(null),
      summary: lines.join("\n"),
      dashboardUrl:
        host.classes.length === 1
          ? host.classes[0].url
          : `${getAppUrl()}/dashboard/go/expert/appointments`,
    },
    dedupeKey: `class-dates-low:${host.userId}:${day}`,
  });
  await stageClassDatesLowEmail(tx, {
    expertUserId: host.userId,
    localDay: day,
    classes: host.classes.map((c, i) => ({
      title: c.title,
      line: lines[i],
      url: c.url,
    })),
  });
  return true;
}

/** Reminds every host due today; the outbox relays send what is staged here. */
export async function remindClassDatesLow(args: {
  db: PrismaLike;
  now: Date;
  /** Runs `write` in a transaction of its own. */
  inTx: (write: (tx: Tx) => Promise<boolean>) => Promise<boolean>;
  pastDeadline: () => boolean;
}): Promise<{ sent: number; errors: string[] }> {
  const { db, now, inTx, pastDeadline } = args;
  const rows = await db.class.findMany({
    where: runningLow(now),
    select: SELECT,
    orderBy: { schedulingPeriodEndsAt: "asc" },
    take: CLASSES_PER_RUN,
    relationLoadStrategy: "join",
  });
  const hosts = new Map<string, Host>();
  for (const row of rows) {
    const due = dueClassOf(row, now);
    const user = row.classPlan.expertProfile?.user;
    if (!due || !user) continue;
    const zone = resolveViewerZone({
      userTimezone: user.timezone,
      fallbackZone: DEFAULT_NOTIFICATION_TIMEZONE,
    });
    if (!inWakingHours(now, zone)) continue;
    const host = hosts.get(user.id) ?? { userId: user.id, zone, classes: [] };
    host.classes.push(due);
    hosts.set(user.id, host);
  }
  if (hosts.size === 0) return { sent: 0, errors: [] };

  const [quiet, claimed] = await Promise.all([
    usersInQuietHours(db, [...hosts.keys()], now),
    db.idempotencyRecord.findMany({
      where: {
        scope: CLAIM_SCOPE,
        key: {
          in: [...hosts.values()].flatMap((h) =>
            h.classes.map((c) => c.claimKey),
          ),
        },
      },
      select: { key: true, userId: true },
    }),
  ]);
  const told = new Set(claimed.map((row) => `${row.userId}|${row.key}`));
  let sent = 0;
  const errors: string[] = [];
  for (const host of hosts.values()) {
    const classes = host.classes.filter(
      (c) => !told.has(`${host.userId}|${c.claimKey}`),
    );
    if (quiet.has(host.userId) || classes.length === 0) continue;
    // The next run picks up whoever is left.
    if (pastDeadline()) break;
    try {
      if (await inTx((tx) => tellHost(tx, { ...host, classes }, now)))
        sent += 1;
    } catch (error) {
      errors.push(
        `Class dates reminder failed for user ${host.userId}: ${error}`,
      );
    }
  }
  return { sent, errors };
}
