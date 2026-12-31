/**
 * Settles webinars and classes whose host set a minimum group. The hourly job
 * confirms, asks or cancels each one once; a confirmed event is never cancelled
 * for low numbers. The cancel is the ordinary whole-event cancel, so refunds,
 * notices and room access have one implementation.
 */
import type { Prisma } from "@prisma/client";

import { liveOccurrenceWhere } from "@/lib/appointments/occurrences";
import { BookingRuleError } from "@/lib/booking/booking-rule-error";
import {
  MIN_SEATS_ASK_HOURS,
  minSeatsAnswerBy,
  minSeatsStep,
} from "@/lib/booking/min-seats-rules";
import { paidParticipant } from "@/lib/booking/participants";
import { stageMinSeatsEmail } from "@/lib/email/senders/booking";
import { DEFAULT_NOTIFICATION_TIMEZONE } from "@/lib/novu/humanize";
import { stageBell } from "@/lib/novu/stage-bell";
import { NOVU_WORKFLOWS, notificationScope } from "@/lib/novu/workflows";
import type { PrismaLike, Tx } from "@/lib/prisma";
import { formatDateTimeLabel } from "@/lib/time/display";
import { resolveViewerZone } from "@/lib/time/viewer-zone";
import { getAppUrl } from "@/lib/url";

const HOUR_MS = 3_600_000;
const EVENTS_PER_RUN = 50;

export type GroupKind = "webinar" | "class";

const LEARNER_SEAT = {
  role: "LEARNER",
  ...paidParticipant(),
} satisfies Prisma.AppointmentParticipantWhereInput;

/** Unsettled events whose first session is close and has not started. */
const dueAppointments = (now: Date) =>
  ({
    deletedAt: null,
    occurrences: {
      some: {
        ...liveOccurrenceWhere,
        startsAt: {
          gt: now,
          lte: new Date(now.getTime() + MIN_SEATS_ASK_HOURS * HOUR_MS),
        },
      },
      none: { ...liveOccurrenceWhere, startsAt: { lte: now } },
    },
    OR: [
      {
        webinar: {
          status: "SCHEDULED",
          deletedAt: null,
          minSeatsConfirmedAt: null,
          webinarPlan: { minSeats: { not: null } },
        },
      },
      {
        class: {
          status: "SCHEDULED",
          deletedAt: null,
          minSeatsConfirmedAt: null,
          classPlan: { minSeats: { not: null } },
        },
      },
    ],
  }) satisfies Prisma.AppointmentWhereInput;

const PLAN_SELECT = {
  title: true,
  minSeats: true,
  expertProfile: {
    select: { id: true, user: { select: { id: true, timezone: true } } },
  },
} as const;

const SELECT = {
  id: true,
  webinar: {
    select: {
      id: true,
      minSeatsAskedFor: true,
      webinarPlan: { select: PLAN_SELECT },
    },
  },
  class: {
    select: {
      id: true,
      minSeatsAskedFor: true,
      classPlan: { select: PLAN_SELECT },
    },
  },
  occurrences: {
    where: liveOccurrenceWhere,
    orderBy: { startsAt: "asc" },
    take: 1,
    select: { startsAt: true },
  },
  participants: { where: LEARNER_SEAT, select: { userId: true } },
} satisfies Prisma.AppointmentSelect;

export interface MinSeatsEvent {
  appointmentId: string;
  kind: GroupKind;
  eventId: string;
  title: string;
  minSeats: number;
  paidSeats: number;
  firstStart: Date;
  askedFor: Date | null;
  host: { userId: string; expertProfileId: string; timezone: string | null };
}

function eventOf(
  row: Prisma.AppointmentGetPayload<{ select: typeof SELECT }>,
): MinSeatsEvent | null {
  const event = row.webinar ?? row.class;
  const plan = row.webinar?.webinarPlan ?? row.class?.classPlan;
  const firstStart = row.occurrences[0]?.startsAt;
  if (!event || !plan?.minSeats || !plan.expertProfile || !firstStart)
    return null;
  return {
    appointmentId: row.id,
    kind: row.webinar ? "webinar" : "class",
    eventId: event.id,
    title: plan.title,
    minSeats: plan.minSeats,
    paidSeats: new Set(row.participants.map((p) => p.userId)).size,
    firstStart,
    askedFor: event.minSeatsAskedFor,
    host: {
      userId: plan.expertProfile.user.id,
      expertProfileId: plan.expertProfile.id,
      timezone: plan.expertProfile.user.timezone,
    },
  };
}

type EventWrite = Pick<Tx, "webinar" | "class">;

/** Writes the event only while it is still scheduled and unconfirmed; false when another door settled it first. */
async function writeUnconfirmed(
  db: EventWrite,
  event: { kind: GroupKind; eventId: string },
  data: { minSeatsConfirmedAt: Date } | { minSeatsAskedFor: Date },
  askedFor?: Prisma.DateTimeNullableFilter,
): Promise<boolean> {
  const args = {
    where: {
      id: event.eventId,
      status: "SCHEDULED" as const,
      minSeatsConfirmedAt: null,
      ...(askedFor ? { minSeatsAskedFor: askedFor } : {}),
    },
    data,
  };
  const { count } =
    event.kind === "webinar"
      ? await db.webinar.updateMany(args)
      : await db.class.updateMany(args);
  return count === 1;
}

const people = (n: number) => `${n} ${n === 1 ? "person" : "people"}`;

/** What the host is asked, in the bell, the email and nowhere else. */
export function minSeatsQuestion(
  event: Pick<MinSeatsEvent, "title" | "minSeats" | "paidSeats" | "firstStart">,
  zone: string,
): { subject: string; summary: string } {
  const by = formatDateTimeLabel(minSeatsAnswerBy(event.firstStart), { zone });
  const joined =
    event.paidSeats === 0
      ? "Nobody has joined yet"
      : `${people(event.paidSeats)} joined so far`;
  return {
    subject: `Decide if ${event.title} should run`,
    summary: `${joined}, and your minimum is ${event.minSeats}. Run it anyway, move it or cancel it by ${by}. If we don't hear from you and it is still short, we'll cancel it and refund everyone in full.`,
  };
}

async function askHost(tx: Tx, event: MinSeatsEvent): Promise<boolean> {
  if (
    !(await writeUnconfirmed(tx, event, { minSeatsAskedFor: event.firstStart }))
  )
    return false;
  const zone = resolveViewerZone({
    userTimezone: event.host.timezone,
    fallbackZone: DEFAULT_NOTIFICATION_TIMEZONE,
  });
  const question = minSeatsQuestion(event, zone);
  const url = `${getAppUrl()}/dashboard/expert/${encodeURIComponent(event.host.expertProfileId)}/appointments/${encodeURIComponent(event.appointmentId)}`;
  await stageBell(tx, {
    workflowId: NOVU_WORKFLOWS.EVENT_SEATS_SOLD,
    recipients: [event.host.userId],
    payload: {
      ...notificationScope(null),
      ...question,
      appointmentId: event.appointmentId,
      dashboardUrl: url,
    },
    dedupeKey: `min-seats:${event.eventId}:${event.firstStart.getTime()}`,
  });
  await stageMinSeatsEmail(tx, {
    expertUserId: event.host.userId,
    entityRef: `appointment:${event.appointmentId}:min-seats:${event.firstStart.getTime()}`,
    ...question,
    url,
  });
  return true;
}

/** Any unsettled event close enough to need a look; the job is idle without one. */
export async function hasMinSeatsWork(
  db: Pick<PrismaLike, "appointment">,
  now: Date,
  outOfTime: () => boolean,
): Promise<boolean> {
  if (outOfTime()) return true;
  const row = await db.appointment.findFirst({
    where: dueAppointments(now),
    select: { id: true },
  });
  return row !== null;
}

export interface MinSeatsRun {
  confirmed: number;
  asked: number;
  cancelled: number;
  errors: string[];
}

/** One pass over every event due a decision; each is settled on its own. */
export async function settleMinSeats(args: {
  db: PrismaLike;
  now: Date;
  inTx: (write: (tx: Tx) => Promise<boolean>) => Promise<boolean>;
  /** The whole-event cancel; false when the event no longer needed it. */
  cancel: (event: MinSeatsEvent) => Promise<boolean>;
  pastDeadline: () => boolean;
}): Promise<MinSeatsRun> {
  const { db, now, inTx, cancel, pastDeadline } = args;
  const rows = await db.appointment.findMany({
    where: dueAppointments(now),
    select: SELECT,
    orderBy: { id: "asc" },
    take: EVENTS_PER_RUN,
    relationLoadStrategy: "join",
  });
  const run: MinSeatsRun = {
    confirmed: 0,
    asked: 0,
    cancelled: 0,
    errors: [],
  };
  for (const row of rows) {
    const event = eventOf(row);
    if (!event) continue;
    if (pastDeadline()) break;
    try {
      const step = minSeatsStep({ ...event, now });
      if (step === "CONFIRM") {
        const done = await writeUnconfirmed(db, event, {
          minSeatsConfirmedAt: now,
        });
        if (done) run.confirmed += 1;
      } else if (step === "ASK") {
        if (await inTx((tx) => askHost(tx, event))) run.asked += 1;
      } else if (step === "CANCEL") {
        if (await cancel(event)) run.cancelled += 1;
      }
    } catch (error) {
      run.errors.push(
        `Minimum group check failed for ${event.kind} ${event.eventId}: ${error}`,
      );
    }
  }
  return run;
}

/** The host runs an event below its minimum. Only an event they were asked about can be confirmed here. */
export async function confirmMinSeats(
  db: EventWrite,
  event: { kind: GroupKind; eventId: string },
  now: Date,
): Promise<boolean> {
  return writeUnconfirmed(
    db,
    event,
    { minSeatsConfirmedAt: now },
    { not: null },
  );
}

/**
 * The cancel's last look, under its event lock: refuses when the host confirmed
 * the event, it was moved, or enough seats sold since the job read it. The write
 * holds the event row, so a confirmation waits and then finds it cancelled.
 */
export async function assertStillTooFewSeats(
  tx: Tx,
  appointmentId: string,
): Promise<void> {
  const row = await tx.appointment.findUnique({
    where: { id: appointmentId },
    select: SELECT,
  });
  const event = row && eventOf(row);
  const short =
    !!event &&
    event.askedFor?.getTime() === event.firstStart.getTime() &&
    event.paidSeats < event.minSeats &&
    (await writeUnconfirmed(
      tx,
      event,
      { minSeatsAskedFor: event.firstStart },
      { equals: event.firstStart },
    ));
  if (short) return;
  throw new BookingRuleError(
    "MIN_SEATS_SETTLED",
    "This event no longer needs to be cancelled for low numbers.",
  );
}
