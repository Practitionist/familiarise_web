/**
 * The host adds dates to a sold class whose sessions are not all dated yet.
 * Each new session takes a number its learners were sold and no session holds,
 * starts at least 7 days ahead and ends by the class's stored end. The host and
 * every co-host must be free; a learner who already had a booking then, or any
 * learner when the day is not one the class promised, may give that one session
 * back (`moved-session-share.ts`).
 */
import prisma, { type Tx } from "@/lib/prisma";
import { isDeadOccurrence } from "@/lib/appointments/occurrences";
import { collaboratorUserIds } from "@/lib/collaborators/recipients";
import { isExclusionViolation } from "@/lib/db/pg-errors";
import { stageClassDatesAddedEmails } from "@/lib/email/senders/booking";
import { followClassSessions } from "@/lib/booking/allocation/event-data";
import { mayHostSession } from "@/lib/enterprise/membership-guards";
import type { StagedTrigger } from "@/lib/novu/outbox";
import { appointmentItemHref, notificationHref } from "@/lib/novu/resolve-href";
import {
  flushNotificationsAfter,
  type StagedEmailBundleEntry,
} from "@/lib/novu/stage-then-attempt";
import { NOVU_WORKFLOWS } from "@/lib/novu/workflows";
import { recomputeEarningsHold } from "@/lib/payments/payouts/earnings-hold";
import { formatForViewer, type ViewerZone } from "@/lib/time/viewer-zone";
import { requestLockTiers } from "@/utils/appointmentlock";
import { seatHoldingParticipant } from "@/utils/scheduling-engine/occupancyPolicy";
import { BookingRuleError } from "./booking-rule-error";
import { assertClassDailyCap } from "./class-daily-cap";
import type { PatternRow } from "./class-pattern";
import { fromPromisedTimes, outsidePromisedDays } from "./class-rhythm";
import { assertTimesOpen } from "./class-move";
import { stageBellsByZone, zoned, type HostedClass } from "./class-sessions";
import { eventEndOf, eventTimeRefusal } from "./event-time-rules";
import {
  acceptedCohostProfileIds,
  hostBatchEntries,
  lockHostBatchInTx,
  lockPlanForMove,
  withHostSlotBatch,
} from "./host-slot-batch";
import { seatsWithShareIn } from "./moved-session-share";
import { paidParticipant } from "./participants";
import { attendeeClashes, RETIME_TX_OPTIONS } from "./retime-leave";
import {
  GIVE_BACK_MS,
  readSessionAdds,
  recordAddedSessions,
} from "./session-add-record";

type Window = { startsAt: Date; endsAt: Date };

export interface AddedClassSessions {
  added: { occurrenceId: string; ordinal: number; startsAt: Date }[];
  attendeesWithClash: number;
}

const refuse = (message: string) =>
  new BookingRuleError("CLASS_DATES_NOT_ALLOWED", message);
const invalidTime = (message: string) =>
  new BookingRuleError("EVENT_TIME_INVALID", message, 400);

/** The session numbers the seats were sold that no session of the class holds, lowest first. */
export function undatedSoldNumbers(
  seats: readonly { sessionsSold: readonly number[] }[],
  held: readonly { ordinal: number }[],
): number[] {
  const taken = new Set(held.map((row) => row.ordinal));
  const sold = new Set(seats.flatMap((seat) => seat.sessionsSold));
  return [...sold].filter((n) => !taken.has(n)).sort((a, b) => a - b);
}

/** Each start as a session of `minutes`, earliest first; refuses a bad start and two that overlap. */
export function addedWindows(
  starts: readonly Date[],
  minutes: number,
  now: Date,
): Window[] {
  const windows = starts
    .map((startsAt) => ({ startsAt, endsAt: eventEndOf(startsAt, minutes) }))
    .sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());
  for (const [i, { startsAt }] of windows.entries()) {
    const refusal = eventTimeRefusal(startsAt, "add", now);
    if (refusal) throw invalidTime(refusal.message);
    if (i > 0 && startsAt < windows[i - 1].endsAt) {
      throw invalidTime(
        "Two of the new dates overlap. Space the sessions apart.",
      );
    }
  }
  return windows;
}

export interface ClassDatesToAdd {
  /** How many sessions the learners bought have no date yet. */
  undated: number;
  sessionMinutes: number;
  schedulingTimezone: string;
  /** Every new session ends by then. */
  endsAt: Date | null;
  /** The weekly times the class promised; empty when it promised none. */
  usualTimes: PatternRow[];
  /** The starts of the sessions that hold their day already. */
  datedStarts: Date[];
}

/** What the host's "Add dates" opens with. */
export async function readClassDatesToAdd(
  hosted: HostedClass,
): Promise<ClassDatesToAdd> {
  const cls = await prisma.class.findUniqueOrThrow({
    where: { id: hosted.cls.id },
    select: {
      schedulingTimezone: true,
      schedulingPeriodEndsAt: true,
      promisedTimes: true,
    },
  });
  const { seats, held } = await soldAndHeld(prisma, hosted.appointment.id);
  return {
    undated: undatedSoldNumbers(seats, held).length,
    sessionMinutes: await sessionMinutes(hosted),
    schedulingTimezone: cls.schedulingTimezone,
    endsAt: cls.schedulingPeriodEndsAt,
    usualTimes: fromPromisedTimes(cls.promisedTimes),
    datedStarts: held
      .filter((row) => !isDeadOccurrence(row))
      .map((row) => row.startsAt),
  };
}

interface AddArgs {
  hosted: HostedClass;
  starts: readonly Date[];
  actorUserId: string;
  /** The zone a refusal names a time in. */
  viewer: ViewerZone;
  /** Asked once the locks are held: a role lost while the request waited writes nothing. */
  stillHost: () => Promise<boolean>;
}

/** Adds every date or none; the same list again answers as the first time. Null when the caller lost the role. */
export async function addClassSessions(
  args: AddArgs,
): Promise<AddedClassSessions | null> {
  try {
    return await addOnce(args);
  } catch (error) {
    const again =
      error instanceof BookingRuleError
        ? await alreadyAdded(args.hosted.appointment.id, args.starts)
        : null;
    if (again) return again;
    throw error;
  }
}

async function addOnce(args: AddArgs): Promise<AddedClassSessions | null> {
  const { hosted, starts } = args;
  const appointmentId = hosted.appointment.id;
  const plan = hosted.cls.classPlan;
  const windows = addedWindows(
    starts,
    await sessionMinutes(hosted),
    new Date(),
  );
  const profiles = [
    ...(plan.expertProfileId ? [plan.expertProfileId] : []),
    ...(await acceptedCohostProfileIds("CLASS", plan.id)),
  ];
  const batch = hostBatchEntries(profiles, windows);
  const { withEventCheckoutLock, withAppointmentLock } = requestLockTiers();
  // Lock order: event checkout → appointment → host + co-host slot batch → plan row.
  const result = await withEventCheckoutLock(
    { appointmentType: "CLASS", eventId: hosted.cls.id },
    () =>
      withAppointmentLock(appointmentId, () =>
        withHostSlotBatch(batch, async () => {
          if (!(await args.stillHost())) return null;
          return prisma.$transaction(async (tx) => {
            await lockHostBatchInTx(tx, batch);
            await lockPlanForMove(tx, "CLASS", plan.id, profiles);
            return commitAdd(tx, args, windows);
          }, RETIME_TX_OPTIONS);
        }),
      ),
  );
  if (!result) return null;
  await flushNotificationsAfter(result.notices, "class-session-add");
  return result.answer;
}

/** The class's sessions keep one length: that of its latest session, else the plan's. */
async function sessionMinutes({ appointment, cls }: HostedClass) {
  const last = await prisma.appointmentOccurrence.findFirst({
    where: { appointmentId: appointment.id, deletedAt: null },
    orderBy: { startsAt: "desc" },
    select: { startsAt: true, endsAt: true },
  });
  if (last)
    return Math.round((last.endsAt.getTime() - last.startsAt.getTime()) / 60e3);
  const plan = await prisma.classPlan.findUniqueOrThrow({
    where: { id: cls.classPlan.id },
    select: { sessionDurationInHours: true },
  });
  return Math.round(plan.sessionDurationInHours * 60);
}

async function commitAdd(tx: Tx, args: AddArgs, windows: Window[]) {
  const { hosted, actorUserId } = args;
  const appointmentId = hosted.appointment.id;
  const plan = hosted.cls.classPlan;
  const now = new Date();
  const { schedulingTimezone, promisedTimes } = await assertClassTakesDates(
    tx,
    args,
    windows,
  );
  const numbers = await freeNumbers(tx, appointmentId, windows.length);
  await assertTimesOpen(tx, { ...args, windows }, plan.expertProfileId);
  await assertClassDailyCap(
    tx,
    appointmentId,
    { movingIds: [], starts: windows.map((w) => w.startsAt) },
    schedulingTimezone,
    "Pick another day.",
  );

  const seats = await tx.appointmentParticipant.findMany({
    where: { appointmentId, ...seatHoldingParticipant(now) },
    select: { id: true, userId: true, sessionsSold: true },
  });
  const learners = seats.filter((seat) => seat.userId !== actorUserId);
  const added: (Window & {
    id: string;
    ordinal: number;
    outsidePromise: boolean;
    clashing: Set<string>;
  })[] = [];
  for (const [i, window] of windows.entries()) {
    const clashing = await attendeeClashes(
      tx,
      appointmentId,
      learners.map((seat) => seat.userId),
      window,
    );
    const { id } = await createSession(tx, {
      ...window,
      appointmentId,
      ordinal: numbers[i],
      expertProfileId: plan.expertProfileId,
    });
    added.push({
      ...window,
      id,
      ordinal: numbers[i],
      outsidePromise: outsidePromisedDays(
        window.startsAt,
        promisedTimes,
        schedulingTimezone,
      ),
      clashing: new Set(clashing),
    });
  }
  await recordAddedSessions(tx, {
    appointmentId,
    organizationId: hosted.appointment.organizationId,
    actorUserId,
    at: now,
    sessions: added.map(({ id, outsidePromise, clashing }) => ({
      id,
      outsidePromise,
      clashingSeatIds: learners
        .filter((seat) => clashing.has(seat.userId))
        .map((seat) => seat.id),
    })),
  });
  // A date before the first session moves the class's start; none passes its end.
  await followClassSessions(tx, hosted.cls.id);
  await recomputeEarningsHold(tx, appointmentId);
  return {
    answer: {
      added: added.map(({ id, ordinal, startsAt }) => ({
        occurrenceId: id,
        ordinal,
        startsAt,
      })),
      attendeesWithClash: new Set(added.flatMap((s) => [...s.clashing])).size,
    },
    notices: await stageNotices(tx, args, {
      added,
      learners,
      giveBackBy: new Date(now.getTime() + GIVE_BACK_MS),
    }),
  };
}

/** The class is on, its expert may still hold it, and every new session ends inside it. */
async function assertClassTakesDates(
  tx: Tx,
  { hosted, viewer }: AddArgs,
  windows: readonly Window[],
): Promise<{ schedulingTimezone: string; promisedTimes: number[] }> {
  const cls = await tx.class.findUnique({
    where: { id: hosted.cls.id },
    select: {
      status: true,
      schedulingTimezone: true,
      schedulingPeriodEndsAt: true,
      promisedTimes: true,
      classPlan: { select: { expertProfileId: true, organizationId: true } },
    },
  });
  if (cls?.status !== "SCHEDULED") {
    throw refuse("Only a class that is on can get new dates.");
  }
  const host = cls.classPlan.expertProfileId;
  if (host && !(await mayHostSession(tx, cls.classPlan, host))) {
    throw new BookingRuleError(
      "NOT_ACTIVE_ORG_EXPERT",
      "This class's expert is no longer an active expert of the organisation that owns it, so they can't hold new sessions. You can still cancel the class.",
    );
  }
  const end = cls.schedulingPeriodEndsAt;
  if (!end)
    throw refuse("This class has no end date, so it can't get new dates.");
  if (windows.some((w) => w.endsAt > end)) {
    throw invalidTime(
      `This class ends on ${formatForViewer(end, viewer, "EEE d MMM yyyy, h:mm a")}. Pick dates before that.`,
    );
  }
  return cls;
}

/** The seats that paid, and every session row: a missed one keeps its number, which is made up or refunded and never added again. */
async function soldAndHeld(
  db: Pick<Tx, "appointmentParticipant" | "appointmentOccurrence">,
  appointmentId: string,
) {
  const seats = await db.appointmentParticipant.findMany({
    where: { appointmentId, role: "LEARNER", ...paidParticipant() },
    select: { sessionsSold: true },
  });
  const held = await db.appointmentOccurrence.findMany({
    where: { appointmentId, deletedAt: null },
    select: { ordinal: true, startsAt: true, completionStatus: true },
  });
  return { seats, held };
}

/** The numbers `count` new sessions take, or the refusal when fewer sold sessions are still undated. */
async function freeNumbers(tx: Tx, appointmentId: string, count: number) {
  const { seats, held } = await soldAndHeld(tx, appointmentId);
  if (seats.length === 0) {
    throw new BookingRuleError(
      "USE_TIMINGS",
      "This class has no learners yet, so use Set times instead.",
    );
  }
  const free = undatedSoldNumbers(seats, held);
  if (free.length < count) {
    throw new BookingRuleError(
      "CLASS_DATES_FULL",
      free.length === 0
        ? "Every session you sold has a date already."
        : `Only ${free.length} of the sessions you sold ${free.length === 1 ? "has" : "have"} no date yet. Pick at most ${free.length}.`,
    );
  }
  return free;
}

async function createSession(
  tx: Tx,
  data: Window & {
    appointmentId: string;
    ordinal: number;
    expertProfileId: string | null;
  },
): Promise<{ id: string }> {
  try {
    return await tx.appointmentOccurrence.create({
      data: { ...data, isTentative: false },
      select: { id: true },
    });
  } catch (error) {
    if (isExclusionViolation(error)) {
      throw new BookingRuleError(
        "SCHEDULE_CONFLICT",
        "One of the new dates conflicts with another confirmed session on your calendar.",
      );
    }
    throw error;
  }
}

/** One bell and one email per seat naming its own clashes, and a bell to the plan's team. */
async function stageNotices(
  tx: Tx,
  { hosted, actorUserId }: AddArgs,
  notice: {
    added: readonly {
      id: string;
      ordinal: number;
      startsAt: Date;
      outsidePromise: boolean;
      clashing: Set<string>;
    }[];
    learners: readonly { userId: string; sessionsSold: number[] }[];
    giveBackBy: Date;
  },
): Promise<{ bells: StagedTrigger[]; emails: StagedEmailBundleEntry[] }> {
  const { added, learners, giveBackBy } = notice;
  const appointmentId = hosted.appointment.id;
  const plan = hosted.cls.classPlan;
  const withShare = new Map<string, Set<string>>();
  for (const { id, outsidePromise, clashing } of added) {
    if (outsidePromise || clashing.size > 0)
      withShare.set(id, await seatsWithShareIn(tx, appointmentId, [id]));
  }
  const listed = (dates: readonly Date[]) => (zone: string) =>
    dates.map((date) => zoned(date, zone)).join("; ");
  const dates = added.map((session) => session.startsAt);
  const dedupeKey = `dates-added:${added[0].id}`;

  const groups = new Map<
    string,
    {
      userIds: string[];
      dates: Date[];
      clashes: Date[];
      outsideDays: Date[];
      giveBackBy?: Date;
    }
  >();
  for (const { userId, sessionsSold } of learners) {
    // A late joiner hears only of the sessions they bought.
    const bought = added.filter(
      ({ ordinal }) =>
        sessionsSold.length === 0 || sessionsSold.includes(ordinal),
    );
    if (bought.length === 0) continue;
    const clashing = bought.filter((session) => session.clashing.has(userId));
    const outside = bought.filter((session) => session.outsidePromise);
    const mayGiveBack = [...clashing, ...outside].some((session) =>
      withShare.get(session.id)?.has(userId),
    );
    const key = [mayGiveBack, bought, clashing]
      .map((part) =>
        Array.isArray(part) ? part.map((session) => session.id).join() : part,
      )
      .join(":");
    const group = groups.get(key) ?? {
      userIds: [],
      dates: bought.map((session) => session.startsAt),
      clashes: clashing.map((session) => session.startsAt),
      outsideDays: outside.map((session) => session.startsAt),
      ...(mayGiveBack ? { giveBackBy } : {}),
    };
    group.userIds.push(userId);
    groups.set(key, group);
  }

  const bells: StagedTrigger[] = [];
  const emails: StagedEmailBundleEntry[] = [];
  const bookingUrl = appointmentItemHref(appointmentId);
  for (const group of groups.values()) {
    bells.push(
      ...(await stageBellsByZone(
        tx,
        NOVU_WORKFLOWS.CLASS_DATES_ADDED,
        group.userIds,
        (zone) => ({
          planTitle: plan.title,
          dates: listed(group.dates)(zone),
          clashes: listed(group.clashes)(zone),
          outsideDays: listed(group.outsideDays)(zone),
          giveBackBy: group.giveBackBy ? zoned(group.giveBackBy, zone) : "",
          dashboardUrl: bookingUrl,
        }),
        dedupeKey,
        "SERIES_MOVED",
      )),
    );
    emails.push({
      rows: await stageClassDatesAddedEmails(tx, {
        appointmentId,
        ...group,
        planTitle: plan.title,
        dashboardUrl: bookingUrl,
      }),
      emailType: "CLASS_DATES_ADDED",
    });
  }

  const team = [
    plan.expertProfile?.user.id,
    ...(await collaboratorUserIds("class", plan.id, tx)),
  ].filter(
    (id): id is string =>
      !!id &&
      id !== actorUserId &&
      !learners.some((seat) => seat.userId === id),
  );
  if (team.length > 0) {
    bells.push(
      ...(await stageBellsByZone(
        tx,
        NOVU_WORKFLOWS.CLASS_DATES_ADDED,
        [...new Set(team)],
        (zone) => ({
          planTitle: plan.title,
          dates: listed(dates)(zone),
          clashes: "",
          outsideDays: "",
          giveBackBy: "",
          dashboardUrl: notificationHref(
            hosted.appointment.organizationId,
            "appointments",
          ),
        }),
        `${dedupeKey}:team`,
      )),
    );
  }
  return { bells, emails };
}

/** The first answer again when every start listed was already added; else null. */
async function alreadyAdded(
  appointmentId: string,
  starts: readonly Date[],
): Promise<AddedClassSessions | null> {
  const rows = await prisma.appointmentOccurrence.findMany({
    where: {
      appointmentId,
      startsAt: { in: [...starts] },
      deletedAt: null,
      completionStatus: "SCHEDULED",
    },
    orderBy: { startsAt: "asc" },
    select: { id: true, ordinal: true, startsAt: true },
  });
  const adds = await readSessionAdds(
    prisma,
    rows.map((row) => row.id),
  );
  if (starts.length === 0 || rows.length !== starts.length) return null;
  if (rows.some((row) => !adds.has(row.id))) return null;
  return {
    added: rows.map(({ id, ...row }) => ({ occurrenceId: id, ...row })),
    attendeesWithClash: new Set(
      [...adds.values()].flatMap((add) => [...add.clashingSeatIds]),
    ).size,
  };
}
