/**
 * The host adds a free extra session to a sold class or mentorship, and may move or cancel it before it starts. An extra is a
 * booking of its own linked to the sold one (`extra-sessions.ts`): it changes no refund, earning, strike or session of it.
 *
 * Lock order is the class move's: event checkout → appointment → host and co-host slot batch, then the plan row.
 */
import type { Prisma } from "@prisma/client";

import { collaboratorUserIds } from "@/lib/collaborators/recipients";
import { isExclusionViolation } from "@/lib/db/pg-errors";
import {
  stageAppointmentCancelledEmail,
  stageAppointmentRescheduledEmail,
} from "@/lib/email/senders/booking";
import { planTitleOrSessionLabel } from "@/lib/novu/humanize";
import { appointmentItemHref } from "@/lib/novu/resolve-href";
import {
  notifyAppointmentBooked,
  notifyAppointmentCancelled,
  notifyAppointmentRescheduled,
} from "@/lib/novu/service";
import type { StagedTrigger } from "@/lib/novu/outbox";
import { flushNotificationsAfter } from "@/lib/novu/stage-then-attempt";
import { notificationScope } from "@/lib/novu/workflows";
import prisma, { type Tx } from "@/lib/prisma";
import type { ViewerZone } from "@/lib/time/viewer-zone";
import { requestLockTiers } from "@/utils/appointmentlock";
import { BookingRuleError } from "./booking-rule-error";
import {
  verifyCohostsFreeForMove,
  verifyHostFreeForMove,
  verifyWithinHostHours,
} from "./class-sessions";
import {
  assertStillSold,
  parentWord,
  readSoldSessions,
  type ExtraParent,
  type SoldReads,
} from "./extra-session-parent";
import {
  extraSessionLengthRefusal,
  extraSessionTimeRefusal,
  extraSessionUse,
} from "./extra-session-rules";
import { SOLD_LEARNER_SEAT, syncExtraSeats } from "./extra-session-seats";
import {
  acceptedCohostProfileIds,
  hostBatchEntries,
  lockHostBatchInTx,
  lockPlanForMove,
  withHostSlotBatch,
} from "./host-slot-batch";
import { RESCHEDULE_LEAD_TIME_MS } from "./lead-time";
import {
  attendeeClashes,
  RETIME_TX_OPTIONS,
  splitByClash,
} from "./retime-leave";
import { sessionMoveReason } from "./session-move-record";
import {
  appendCreationHistory,
  transitionOccurrenceCompletion,
} from "./transitions";

const EXTRA_KIND = "EXTRA_SESSION" as const;
const MINUTE_MS = 60_000;

const EXTRA_SESSION_SELECT = {
  id: true,
  ordinal: true,
  startsAt: true,
  endsAt: true,
  completionStatus: true,
  deletedAt: true,
} satisfies Prisma.AppointmentOccurrenceSelect;

type ExtraSession = Prisma.AppointmentOccurrenceGetPayload<{
  select: typeof EXTRA_SESSION_SELECT;
}>;

export interface PlacedExtraSession {
  extra: {
    id: string;
    occurrenceId: string;
    ordinal: number;
    startsAt: Date;
    endsAt: Date;
  };
  allowed: number;
  used: number;
  attendeesWithClash: number;
}

/** What the booking was sold with and the extras it has had, cancelled ones included. */
async function readState(db: SoldReads, parent: ExtraParent) {
  const [sold, bookings] = await Promise.all([
    readSoldSessions(db, parent),
    db.appointment.findMany({
      where: { extraOfAppointmentId: parent.appointmentId },
      select: { id: true, occurrences: { select: EXTRA_SESSION_SELECT } },
    }),
  ]);
  const extras = bookings
    .flatMap(({ id, occurrences }) =>
      occurrences.map((session) => ({ id, session })),
    )
    .sort(
      (a, b) => a.session.startsAt.getTime() - b.session.startsAt.getTime(),
    );
  return {
    ...sold,
    extras,
    use: extraSessionUse(
      sold.sold,
      extras.map(({ session }) => session),
    ),
  };
}

/** The booking's extras in time order, with how many it may have and has used. */
export async function readExtraSessions(db: SoldReads, parent: ExtraParent) {
  const { extras, endsAt, longestMinutes, use } = await readState(db, parent);
  return {
    allowed: use.allowed,
    used: use.used,
    longestMinutes,
    lastSoldEndsAt: endsAt,
    extras: extras.map(({ id, session }) => ({
      id,
      occurrenceId: session.id,
      ordinal: session.ordinal,
      startsAt: session.startsAt,
      endsAt: session.endsAt,
      cancelled: session.completionStatus === "CANCELLED",
    })),
  };
}

const invalidTime = (message: string) =>
  new BookingRuleError("EVENT_TIME_INVALID", message, 400);
const notCancellable = (message: string) =>
  new BookingRuleError("SESSION_NOT_CANCELLABLE", message);
const notMovable = (message: string) =>
  new BookingRuleError("RETIME_NOT_ALLOWED", message);

/** The extra asked for, or the door's own refusal when it belongs to another booking. */
function findExtra(
  { extras }: Awaited<ReturnType<typeof readState>>,
  { kind }: ExtraParent,
  extraId: string,
  refusal: (message: string) => BookingRuleError,
) {
  const extra = extras.find(({ id }) => id === extraId);
  if (!extra) {
    throw refusal(`That extra session isn't part of this ${parentWord(kind)}.`);
  }
  return extra;
}

/** Runs the write that takes a time, with the database's own overlap refusal in words. */
async function orTaken<T>(write: () => Promise<T>): Promise<T> {
  try {
    return await write();
  } catch (error) {
    if (isExclusionViolation(error)) {
      throw new BookingRuleError(
        "SCHEDULE_CONFLICT",
        "That time conflicts with another confirmed session on your calendar.",
        409,
      );
    }
    throw error;
  }
}

const seatedLearners = async (
  db: Pick<Tx, "appointmentParticipant">,
  appointmentId: string,
) =>
  (
    await db.appointmentParticipant.findMany({
      where: { appointmentId, ...SOLD_LEARNER_SEAT },
      select: { userId: true },
    })
  ).map((seat) => seat.userId);

/** The bell both notices share. It opens the class or plan, because an extra has no page of its own. */
const extraBell = (parent: ExtraParent, startsAt: Date) => {
  const { plan, appointmentId } = parent;
  return {
    ...notificationScope(parent.organizationId),
    appointmentId,
    appointmentType: EXTRA_KIND,
    expertName: plan.expertProfile?.user.name ?? "Your host",
    learnerName: "Participant",
    planTitle: planTitleOrSessionLabel(plan.title, parent.kind),
    dateTime: startsAt.toISOString(),
    dashboardUrl: appointmentItemHref(appointmentId),
  };
};

/** The expert and co-hosts who did not act themselves and are not learners here. A mentorship has no co-hosts. */
const hostSideToTell = async (
  tx: Tx,
  { kind, plan }: ExtraParent,
  told: readonly string[],
) => {
  const team = [
    plan.expertProfile?.user.id,
    ...(kind === "class" ? await collaboratorUserIds(kind, plan.id, tx) : []),
  ];
  return [...new Set(team)].filter(
    (id): id is string => !!id && !told.includes(id),
  );
};

/** Adds the extra, or answers with the one already at that time; nothing is written when it refuses. */
export async function addExtraSession(args: {
  parent: ExtraParent;
  startsAt: Date;
  minutes: number;
  actorUserId: string;
  /** The zone a refusal names a time in. */
  viewer?: ViewerZone;
}): Promise<PlacedExtraSession> {
  const { parent, startsAt, minutes, actorUserId, viewer } = args;
  const { appointmentId, plan } = parent;
  const hostProfileId = plan.expertProfileId;
  const window = {
    startsAt,
    endsAt: new Date(startsAt.getTime() + minutes * MINUTE_MS),
  };
  const { endsAt } = window;

  const { bells, ...result } = await withExtraTime(
    parent,
    window,
    async (tx): Promise<PlacedExtraSession & StagedBells> => {
      const now = new Date();
      const learners = await seatedLearners(tx, appointmentId);
      const state = await readState(tx, parent);
      const same = state.extras.find(
        ({ session }) =>
          session.completionStatus === "SCHEDULED" &&
          session.startsAt.getTime() === startsAt.getTime() &&
          session.endsAt.getTime() === endsAt.getTime(),
      );
      if (same) return { ...answer(same, state.use, 0), bells: [] };

      await assertStillSold(tx, parent, learners.length);
      const { allowed, used, nextOrdinal } = state.use;
      if (used >= allowed) {
        throw new BookingRuleError(
          "EXTRA_SESSIONS_USED_UP",
          `This ${parentWord(parent.kind)} has used ${used} of ${allowed} extra sessions. To teach more, open a new ${parentWord(parent.kind)}.`,
        );
      }
      const refusal = extraSessionLengthRefusal(minutes, state.longestMinutes);
      if (refusal) throw invalidTime(refusal);
      const busy = await assertExtraTime(tx, {
        parent,
        window,
        learners,
        soldEndsAt: state.endsAt,
        now,
        viewer,
      });
      const added = await createExtra(tx, parent, {
        ordinal: nextOrdinal,
        ...window,
        expertProfileId: hostProfileId,
      });
      await appendCreationHistory(
        tx,
        "OCCURRENCE",
        added.session.id,
        "SCHEDULED",
        {
          actorUserId,
          organizationId: parent.organizationId,
          appointmentId: added.id,
          reason: "extra-session-added",
          at: now,
        },
      );
      await syncExtraSeats(tx, appointmentId, now);

      const audiences = [
        learners.filter((id) => id !== actorUserId),
        await hostSideToTell(tx, parent, [actorUserId, ...learners]),
      ].filter((userIds) => userIds.length > 0);
      const bells: StagedBells["bells"] = [];
      for (const userIds of audiences) {
        const staged = await notifyAppointmentBooked(
          userIds,
          extraBell(parent, startsAt),
          {
            tx,
            deferAttempt: true,
            entityRef: `appointment:${added.id}`,
            dedupeKey: `extra-added:${added.id}`,
          },
        );
        bells.push(...staged.map((r) => r.staged));
      }
      return {
        ...answer(added, { allowed, used: used + 1 }, busy.length),
        bells,
      };
    },
  );
  await flushNotificationsAfter({ bells, emails: [] }, "extra-added");
  return result;
}

type StagedBells = { bells: Array<StagedTrigger | undefined> };

/**
 * Runs `write` in one transaction holding everybody's time that the session needs: the host's, a class's co-hosts',
 * and a mentorship learner's, who can't be in two calls at once.
 */
async function withExtraTime<T>(
  { kind, appointmentId, eventId, plan }: ExtraParent,
  window: { startsAt: Date; endsAt: Date },
  write: (tx: Tx) => Promise<T>,
): Promise<T> {
  const isClass = kind === "class";
  const profiles = [
    ...(plan.expertProfileId ? [plan.expertProfileId] : []),
    ...(isClass ? await acceptedCohostProfileIds("CLASS", plan.id) : []),
  ];
  const batch = hostBatchEntries(profiles, [window]);
  const learnerTimes = isClass
    ? []
    : (await seatedLearners(prisma, appointmentId)).map((userId) => ({
        userId,
        ...window,
      }));
  const { withEventCheckoutLock, withAppointmentLock } = requestLockTiers();
  return await withEventCheckoutLock(
    isClass ? { appointmentType: "CLASS", eventId } : null,
    () =>
      withAppointmentLock(appointmentId, () =>
        withHostSlotBatch(batch, () =>
          prisma.$transaction(async (tx) => {
            await lockHostBatchInTx(tx, batch, learnerTimes);
            if (isClass) await lockPlanForMove(tx, "CLASS", plan.id, profiles);
            return await write(tx);
          }, RETIME_TX_OPTIONS),
        ),
      ),
  );
}

/**
 * Refuses a time an extra can't have: too soon, too late, or not open for the host and co-hosts. Answers which
 * learners are busy then; a mentorship's one learner being busy refuses it, because nobody else would come.
 */
async function assertExtraTime(
  tx: Tx,
  args: {
    parent: ExtraParent;
    /** The extra being moved: its own old time is no conflict. */
    extraId?: string;
    window: { startsAt: Date; endsAt: Date };
    learners: string[];
    soldEndsAt: Date;
    now: Date;
    viewer?: ViewerZone;
  },
): Promise<string[]> {
  const { parent, extraId, window, learners, now, viewer } = args;
  const { kind, plan, appointmentId } = parent;
  const refusal = extraSessionTimeRefusal({
    startsAt: window.startsAt,
    kind,
    soldEndsAt: args.soldEndsAt,
    now,
  });
  if (refusal) throw invalidTime(refusal);
  if (kind === "class") {
    await verifyCohostsFreeForMove(tx, {
      planType: "CLASS",
      planId: plan.id,
      windows: [window],
      appointmentId: extraId ?? null,
      viewer,
    });
  }
  if (plan.expertProfileId) {
    await verifyWithinHostHours(tx, plan.expertProfileId, [window], viewer);
    await verifyHostFreeForMove(tx, {
      expertProfileId: plan.expertProfileId,
      expertUserId: plan.expertProfile?.user.id ?? "",
      ...window,
      appointmentId: extraId ?? null,
    });
  }
  const busy = await attendeeClashes(
    tx,
    extraId ?? appointmentId,
    learners,
    window,
  );
  if (kind === "mentorship" && busy.length > 0) {
    throw new BookingRuleError(
      "SCHEDULE_CONFLICT",
      "Your learner already has another booking at that time. Pick a different one.",
      409,
    );
  }
  return busy;
}

function answer(
  { id, session }: { id: string; session: ExtraSession },
  use: { allowed: number; used: number },
  attendeesWithClash: number,
): PlacedExtraSession {
  return {
    extra: {
      id,
      occurrenceId: session.id,
      ordinal: session.ordinal,
      startsAt: session.startsAt,
      endsAt: session.endsAt,
    },
    allowed: use.allowed,
    used: use.used,
    attendeesWithClash,
  };
}

async function createExtra(
  tx: Tx,
  parent: ExtraParent,
  session: {
    ordinal: number;
    startsAt: Date;
    endsAt: Date;
    expertProfileId: string | null;
  },
): Promise<{ id: string; session: ExtraSession }> {
  const { id, occurrences } = await orTaken(() =>
    tx.appointment.create({
      data: {
        appointmentType: EXTRA_KIND,
        extraOfAppointmentId: parent.appointmentId,
        organizationId: parent.organizationId,
        occurrences: { create: { ...session, isTentative: false } },
      },
      select: { id: true, occurrences: { select: EXTRA_SESSION_SELECT } },
    }),
  );
  return { id, session: occurrences[0] };
}

/**
 * Moves an extra to another time and keeps its number, its length and its place in the allowance. The time it is at
 * already answers the same and tells nobody.
 */
export async function moveExtraSession(args: {
  parent: ExtraParent;
  extraId: string;
  startsAt: Date;
  actorUserId: string;
  /** The zone a refusal names a time in. */
  viewer?: ViewerZone;
}): Promise<PlacedExtraSession> {
  const { parent, extraId, startsAt, actorUserId, viewer } = args;
  // Read first to size the window and its locks; the transaction reads it again.
  const { session: seen } = findExtra(
    await readState(prisma, parent),
    parent,
    extraId,
    notMovable,
  );
  const window = {
    startsAt,
    endsAt: new Date(
      startsAt.getTime() + seen.endsAt.getTime() - seen.startsAt.getTime(),
    ),
  };
  const { result, staged } = await withExtraTime(parent, window, async (tx) => {
    const now = new Date();
    const state = await readState(tx, parent);
    const { session } = findExtra(state, parent, extraId, notMovable);
    const { completionStatus, startsAt: from } = session;
    if (completionStatus !== "SCHEDULED") {
      throw notMovable(
        completionStatus === "CANCELLED"
          ? "This extra session was cancelled. Add another one instead."
          : "This extra session is over, so it can't move.",
      );
    }
    const learners = await seatedLearners(tx, parent.appointmentId);
    const placed = (busy: number) =>
      answer(
        { id: extraId, session: { ...session, ...window } },
        state.use,
        busy,
      );
    if (from.getTime() === startsAt.getTime()) {
      const busy = await attendeeClashes(tx, extraId, learners, window);
      return { result: placed(busy.length), staged: null };
    }
    if (from.getTime() < now.getTime() + RESCHEDULE_LEAD_TIME_MS) {
      throw notMovable(
        "An extra session can only move while it is at least 24 hours away. Cancel it and add another one instead.",
      );
    }
    await assertStillSold(tx, parent, learners.length);
    const busy = await assertExtraTime(tx, {
      parent,
      extraId,
      window,
      learners,
      soldEndsAt: state.endsAt,
      now,
      viewer,
    });
    const moved = await orTaken(() =>
      transitionOccurrenceCompletion(tx, {
        actorUserId,
        organizationId: parent.organizationId,
        appointmentId: extraId,
        reason: sessionMoveReason(from),
        at: now,
        where: {
          id: session.id,
          appointmentId: extraId,
          startsAt: from,
          deletedAt: null,
        },
        to: "SCHEDULED",
        fromIn: ["SCHEDULED"],
        data: window,
        allowZero: true,
      }),
    );
    if (moved === 0) {
      throw notMovable(
        "This extra session changed while you were moving it. Refresh and try again.",
      );
    }
    const audiences = splitByClash(
      learners.filter((id) => id !== actorUserId),
      new Set(busy),
    );
    return {
      result: placed(busy.length),
      staged: await stageMovedNotices(tx, parent, {
        extraId,
        from,
        to: startsAt,
        audiences,
        hostSide: await hostSideToTell(tx, parent, [actorUserId, ...learners]),
      }),
    };
  });
  if (staged) await flushNotificationsAfter(staged, "extra-moved");
  return result;
}

/** The learners get the required bell and email with both times; the host side only the bell. */
async function stageMovedNotices(
  tx: Tx,
  parent: ExtraParent,
  move: {
    extraId: string;
    from: Date;
    to: Date;
    audiences: ReturnType<typeof splitByClash>;
    hostSide: string[];
  },
): Promise<Parameters<typeof flushNotificationsAfter>[0]> {
  const { extraId, from, to, audiences, hostSide } = move;
  const bell = {
    ...extraBell(parent, to),
    outcome: "MOVED" as const,
    oldDateTime: from.toISOString(),
    newDateTime: to.toISOString(),
  };
  // No dedupe key: a second move between the same two times is news again.
  const opts = {
    tx,
    deferAttempt: true,
    entityRef: `appointment:${extraId}`,
  };
  const bells: StagedBells["bells"] = [];
  const rows = [];
  for (const { userIds, clash } of audiences) {
    const staged = await notifyAppointmentRescheduled(
      userIds,
      { ...bell, clash },
      { ...opts, required: { kind: "EVENT_MOVED", recipients: userIds } },
    );
    bells.push(...staged.map((r) => r.staged));
    rows.push(
      ...(await stageAppointmentRescheduledEmail(tx, {
        appointmentId: extraId,
        userIds,
        outcome: "MOVED",
        appointmentType: EXTRA_KIND,
        oldStartsAt: from,
        newStartsAt: to,
        clash,
        requiredFor: userIds,
        dashboardUrl: bell.dashboardUrl,
      })),
    );
  }
  if (hostSide.length > 0) {
    const staged = await notifyAppointmentRescheduled(hostSide, bell, opts);
    bells.push(...staged.map((r) => r.staged));
  }
  return { bells, emails: [{ rows, emailType: "APPOINTMENT_RESCHEDULED" }] };
}

/** Cancels an extra that has not started, which gives its place back; a second cancel answers the same. */
export async function cancelExtraSession(args: {
  parent: ExtraParent;
  extraId: string;
  actorUserId: string;
  /** Moderation ends it with its host's account; absent, the host side cancelled. */
  byStaff?: true;
}): Promise<{ extraId: string; allowed: number; used: number }> {
  const { parent, extraId, actorUserId, byStaff } = args;
  const word = parentWord(parent.kind);

  const write = async (tx: Tx) => {
    const now = new Date();
    const before = await readState(tx, parent);
    const { session } = findExtra(before, parent, extraId, notCancellable);
    if (session.completionStatus === "CANCELLED") {
      return { use: before.use, staged: null };
    }
    const moved = await transitionOccurrenceCompletion(tx, {
      actorUserId,
      organizationId: parent.organizationId,
      appointmentId: extraId,
      reason: "extra-session-cancelled",
      at: now,
      where: {
        id: session.id,
        appointmentId: extraId,
        deletedAt: null,
        startsAt: { gt: now },
      },
      to: "CANCELLED",
      fromIn: ["SCHEDULED"],
      data: { deletedAt: now },
      allowZero: true,
    });
    if (moved === 0) {
      throw notCancellable(
        "An extra session can only be cancelled before it starts.",
      );
    }
    const learners = (await seatedLearners(tx, parent.appointmentId)).filter(
      (id) => id !== actorUserId,
    );
    const team = await hostSideToTell(tx, parent, [actorUserId, ...learners]);
    const goesAhead = `The ${word} itself goes ahead as planned`;
    const bell = {
      ...extraBell(parent, session.startsAt),
      reason: byStaff ? "MODERATION" : goesAhead,
      cancelledBy: byStaff ? ("system" as const) : ("expert" as const),
    };
    const opts = {
      tx,
      deferAttempt: true,
      entityRef: `appointment:${extraId}`,
      dedupeKey: `extra-cancelled:${extraId}`,
    };
    const staged = [
      ...(learners.length > 0
        ? await notifyAppointmentCancelled(learners, bell, {
            ...opts,
            required: {
              kind: byStaff ? "CANCELLED_BY_STAFF" : "CANCELLED_BY_HOST",
              recipients: learners,
            },
          })
        : []),
      ...(team.length > 0
        ? await notifyAppointmentCancelled(team, bell, opts)
        : []),
    ];
    const emails =
      learners.length > 0
        ? await stageAppointmentCancelledEmail(tx, {
            appointmentId: extraId,
            userIds: learners,
            attendeeUserIds: learners,
            requiredFor: learners,
            startsAt: session.startsAt,
            cancelledBy: byStaff ? "Familiarise" : bell.expertName,
            reason: byStaff ? "Account moderation" : goesAhead,
            dashboardUrl: bell.dashboardUrl,
          })
        : [];
    return {
      use: (await readState(tx, parent)).use,
      staged: { bells: staged.map((r) => r.staged), rows: emails },
    };
  };

  const { withAppointmentLock } = requestLockTiers();
  const { use, staged } = await withAppointmentLock(parent.appointmentId, () =>
    prisma.$transaction(write, RETIME_TX_OPTIONS),
  );
  if (staged) {
    await flushNotificationsAfter(
      {
        bells: staged.bells,
        emails: [{ rows: staged.rows, emailType: "APPOINTMENT_CANCELLED" }],
      },
      "extra-cancelled",
    );
  }
  return { extraId, allowed: use.allowed, used: use.used };
}
