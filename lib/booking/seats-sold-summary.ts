// One bell a day to the host and each co-host of a webinar or class, naming how many people joined.
// A summary day closes at 20:00 in the recipient's zone; a later join is the next day's. Nothing on a day without one.

import { formatInTimeZone, fromZonedTime } from "date-fns-tz";
import type { Prisma } from "@prisma/client";
import type { PrismaLike } from "@/lib/prisma";
import { paidParticipant } from "@/lib/booking/participants";
import { firstIdAt } from "@/lib/ids/new-id";
import {
  inWakingHours,
  usersInQuietHours,
} from "@/lib/notifications/quiet-hours";
import { DEFAULT_NOTIFICATION_TIMEZONE } from "@/lib/novu/humanize";
import { deriveTransactionId } from "@/lib/novu/outbox";
import { appointmentItemHref, notificationHref } from "@/lib/novu/resolve-href";
import {
  NOVU_WORKFLOWS,
  notificationScope,
  type EventSeatsSoldPayload,
} from "@/lib/novu/workflows";
import { resolveViewerZone } from "@/lib/time/viewer-zone";

/** The local hour a summary day closes and its bell is due. */
export const SUMMARY_HOUR = 20;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** The last closed day of any zone starts at most two days back, an hour more over a clock change. */
const LOOKBACK_MS = 2 * DAY_MS + 2 * HOUR_MS;
/** Slack for an id minted a little before the instant its row records. */
const ID_SLACK_MS = 5 * 60_000;
const MAX_LINES = 10;

/** Every row that confirmed a seat since the lookback, found on the time-ordered primary key. */
const recentJoins = (now: Date) => {
  const from = now.getTime() - LOOKBACK_MS;
  return {
    id: { gte: firstIdAt(from - ID_SLACK_MS) },
    entity: "SEAT",
    toStatus: "CONFIRMED",
    reason: { in: ["registered", "rejoined"] },
    createdAt: { gte: new Date(from) },
  } satisfies Prisma.BookingStatusHistoryWhereInput;
};

/** The last closed summary day in `zone`: joins in [from, to) belong to it. */
export function closedSummaryDay(now: Date, zone: string) {
  const today = formatInTimeZone(now, zone, "yyyy-MM-dd");
  const dayBefore = (day: string) =>
    new Date(Date.parse(`${day}T00:00:00Z`) - DAY_MS)
      .toISOString()
      .slice(0, 10);
  const closeOf = (day: string) =>
    fromZonedTime(`${day}T${SUMMARY_HOUR}:00:00`, zone);
  const isToday = now >= closeOf(today);
  const day = isToday ? today : dayBefore(today);
  return { day, isToday, from: closeOf(dayBefore(day)), to: closeOf(day) };
}

export interface SoldEvent {
  title: string;
  kind: "webinar" | "class";
  joined: number;
}

const people = (n: number) => `${n} ${n === 1 ? "person" : "people"}`;

/** The bell's title and body: one sentence for one event, one line per event for several. */
export function seatsSoldText(
  events: readonly SoldEvent[],
  isToday: boolean,
): { subject: string; summary: string } {
  const when = isToday ? "today" : "yesterday";
  if (events.length === 1) {
    const [{ joined, kind, title }] = events;
    return {
      subject: `Seats booked ${when}`,
      summary: `${people(joined)} joined your ${kind} ${title} ${when}.`,
    };
  }
  const lines = events.map(
    (e) => `${e.title} (${e.kind}): ${people(e.joined)}`,
  );
  const more = lines.length - MAX_LINES;
  const total = events.reduce((sum, e) => sum + e.joined, 0);
  return {
    subject: `${people(total)} joined your events ${when}`,
    summary: [
      ...lines.slice(0, MAX_LINES),
      ...(more > 0 ? [`and ${more} more event${more === 1 ? "" : "s"}`] : []),
    ].join("\n"),
  };
}

const HOST = {
  select: { deletedAt: true, user: { select: { id: true, timezone: true } } },
} as const;
const PLAN = {
  title: true,
  expertProfile: HOST,
  collaborators: {
    where: { status: "ACCEPTED", tier: "PRESENTER" },
    select: { expertProfile: HOST },
  },
} as const;

/** Any seat confirmed inside the lookback; the job is idle without one. */
export async function hasSeatsSoldSummaryWork(
  db: Pick<PrismaLike, "bookingStatusHistory">,
  now: Date,
  outOfTime: () => boolean,
): Promise<boolean> {
  if (outOfTime()) return true;
  const join = await db.bookingStatusHistory.findFirst({
    where: recentJoins(now),
    select: { id: true },
  });
  return join !== null;
}

/** Each seat still held that was confirmed in the lookback, with when it was. */
async function readJoinedSeats(db: PrismaLike, now: Date) {
  const joins = await db.bookingStatusHistory.findMany({
    where: recentJoins(now),
    select: { entityId: true, createdAt: true },
  });
  const joinsOf = new Map<string, Date[]>();
  for (const { entityId, createdAt } of joins) {
    joinsOf.set(entityId, [...(joinsOf.get(entityId) ?? []), createdAt]);
  }
  if (joinsOf.size === 0) return [];
  const seats = await db.appointmentParticipant.findMany({
    where: {
      id: { in: [...joinsOf.keys()] },
      role: "LEARNER",
      ...paidParticipant(),
      appointment: {
        deletedAt: null,
        OR: [{ webinar: { isNot: null } }, { class: { isNot: null } }],
      },
    },
    select: {
      id: true,
      appointment: {
        select: {
          id: true,
          organizationId: true,
          organization: { select: { name: true } },
          webinar: { select: { webinarPlan: { select: PLAN } } },
          class: { select: { classPlan: { select: PLAN } } },
        },
      },
    },
    relationLoadStrategy: "join",
  });
  return seats.map((seat) => ({
    ...seat,
    joinedAt: joinsOf.get(seat.id) ?? [],
  }));
}

type JoinedSeat = Awaited<ReturnType<typeof readJoinedSeats>>[number];

interface Summary {
  zone: string;
  events: Map<string, SoldEvent & { appointment: JoinedSeat["appointment"] }>;
}

/** The people on each event's host side, with the joins of their own closed day. */
function summariesByHost(
  seats: readonly JoinedSeat[],
  now: Date,
): Map<string, Summary> {
  const byHost = new Map<string, Summary>();
  for (const { appointment, joinedAt } of seats) {
    const plan =
      appointment.webinar?.webinarPlan ?? appointment.class?.classPlan;
    if (!plan) continue;
    const hosts = new Map(
      [plan.expertProfile, ...plan.collaborators.map((c) => c.expertProfile)]
        .filter((profile) => profile && !profile.deletedAt)
        .map((profile) => [profile!.user.id, profile!.user.timezone]),
    );
    for (const [userId, timezone] of hosts) {
      const zone = resolveViewerZone({
        userTimezone: timezone,
        fallbackZone: DEFAULT_NOTIFICATION_TIMEZONE,
      });
      const { from, to } = closedSummaryDay(now, zone);
      if (!joinedAt.some((at) => at >= from && at < to)) continue;
      const summary = byHost.get(userId) ?? { zone, events: new Map() };
      const event = summary.events.get(appointment.id) ?? {
        title: plan.title,
        kind: appointment.webinar ? ("webinar" as const) : ("class" as const),
        joined: 0,
        appointment,
      };
      event.joined += 1;
      summary.events.set(appointment.id, event);
      byHost.set(userId, summary);
    }
  }
  return byHost;
}

function payloadOf(
  { events }: Summary,
  isToday: boolean,
): EventSeatsSoldPayload {
  const sold = [...events.values()].sort((a, b) => b.joined - a.joined);
  const first = sold[0].appointment;
  const text = seatsSoldText(sold, isToday);
  if (sold.length === 1) {
    return {
      ...notificationScope(first.organizationId, first.organization?.name),
      ...text,
      appointmentId: first.id,
      dashboardUrl: appointmentItemHref(first.id),
    };
  }
  // One organisation's events open its list; a mix opens the host's own.
  const orgId = sold.every(
    (e) => e.appointment.organizationId === first.organizationId,
  )
    ? first.organizationId
    : null;
  return {
    ...notificationScope(orgId, first.organization?.name),
    ...text,
    dashboardUrl: notificationHref(orgId, "appointments"),
  };
}

/**
 * Rings every summary that is due: the recipient's day has closed, it is daytime for them and
 * outside their quiet hours, and that day's bell is not staged yet. Their switch is the notifier's to read.
 */
export async function sendSeatsSoldSummaries(args: {
  db: PrismaLike;
  now: Date;
  ring: (
    userId: string,
    payload: EventSeatsSoldPayload,
    dedupeKey: string,
  ) => Promise<unknown>;
  pastDeadline: () => boolean;
}): Promise<{ sent: number; errors: string[] }> {
  const { db, now, ring, pastDeadline } = args;
  const byHost = summariesByHost(await readJoinedSeats(db, now), now);
  const awake = [...byHost].filter(([, { zone }]) => inWakingHours(now, zone));
  if (awake.length === 0) return { sent: 0, errors: [] };
  const due = awake.map(([userId, summary]) => {
    const { day, isToday } = closedSummaryDay(now, summary.zone);
    const dedupeKey = `seats-sold:${userId}:${day}`;
    return {
      userId,
      payload: payloadOf(summary, isToday),
      dedupeKey,
      transactionId: deriveTransactionId(
        NOVU_WORKFLOWS.EVENT_SEATS_SOLD,
        userId,
        {},
        dedupeKey,
      ),
    };
  });
  const [quiet, staged] = await Promise.all([
    usersInQuietHours(
      db,
      due.map((d) => d.userId),
      now,
    ),
    db.notificationOutbox.findMany({
      where: { transactionId: { in: due.map((d) => d.transactionId) } },
      select: { transactionId: true },
    }),
  ]);
  const done = new Set(staged.map((row) => row.transactionId));
  let sent = 0;
  const errors: string[] = [];
  for (const d of due) {
    if (quiet.has(d.userId) || done.has(d.transactionId)) continue;
    // The next run picks up whoever is left.
    if (pastDeadline()) break;
    try {
      await ring(d.userId, d.payload, d.dedupeKey);
      sent += 1;
    } catch (error) {
      errors.push(`Seats-sold summary failed for user ${d.userId}: ${error}`);
    }
  }
  return { sent, errors };
}
