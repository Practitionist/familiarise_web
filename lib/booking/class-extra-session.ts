/**
 * The host adds a free extra session to a sold class, and may cancel it before it starts. An extra is a booking of its
 * own linked to the class (`extra-sessions.ts`): it changes no refund, earning, strike or session of the class.
 *
 * Lock order is the class move's: event checkout → appointment → host and co-host slot batch, then the plan row.
 */
import type { Prisma } from "@prisma/client";

import { collaboratorUserIds } from "@/lib/collaborators/recipients";
import { isExclusionViolation } from "@/lib/db/pg-errors";
import { stageAppointmentCancelledEmail } from "@/lib/email/senders/booking";
import { planTitleOrSessionLabel } from "@/lib/novu/humanize";
import { appointmentItemHref } from "@/lib/novu/resolve-href";
import {
  notifyAppointmentBooked,
  notifyAppointmentCancelled,
} from "@/lib/novu/service";
import { flushNotificationsAfter } from "@/lib/novu/stage-then-attempt";
import { notificationScope } from "@/lib/novu/workflows";
import prisma, { type PrismaLike, type Tx } from "@/lib/prisma";
import type { ViewerZone } from "@/lib/time/viewer-zone";
import { requestLockTiers } from "@/utils/appointmentlock";
import { BookingRuleError } from "./booking-rule-error";
import { assertTimesOpen, clashingAttendees } from "./class-move";
import type { HostedClass } from "./class-sessions";
import {
  extraSessionLengthRefusal,
  extraSessionTimeRefusal,
  extraSessionUse,
  usualSessionMinutes,
} from "./extra-session-rules";
import { SOLD_LEARNER_SEAT, syncExtraSeats } from "./extra-session-seats";
import {
  acceptedCohostProfileIds,
  hostBatchEntries,
  lockHostBatchInTx,
  lockPlanForMove,
  withHostSlotBatch,
} from "./host-slot-batch";
import { isLiveSession, MISS_WHERE } from "./misses";
import { RETIME_TX_OPTIONS } from "./retime-leave";
import {
  appendCreationHistory,
  transitionOccurrenceCompletion,
} from "./transitions";

const EXTRA_KIND = "EXTRA_SESSION" as const;
const MINUTE_MS = 60_000;

/** A session number placed on the class: a live row, or one that was missed. */
const PLACED_SESSION_WHERE = {
  isTentative: false,
  OR: [{ deletedAt: null }, ...MISS_WHERE.OR],
} satisfies Prisma.AppointmentOccurrenceWhereInput;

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

export interface AddedExtraSession {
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

/** What the class was sold with and the extras it has had, cancelled ones included. */
async function readClassSessions(
  db: Pick<PrismaLike, "appointment" | "appointmentOccurrence">,
  classAppointmentId: string,
) {
  const [sold, bookings] = await Promise.all([
    db.appointmentOccurrence.findMany({
      where: { appointmentId: classAppointmentId, ...PLACED_SESSION_WHERE },
      select: EXTRA_SESSION_SELECT,
    }),
    db.appointment.findMany({
      where: { extraOfAppointmentId: classAppointmentId },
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
  const running = sold.filter(isLiveSession);
  const lastSoldEndsAt = new Date(
    Math.max(
      0,
      ...(running.length > 0 ? running : sold).map((s) => s.endsAt.getTime()),
    ),
  );
  return {
    extras,
    lastSoldEndsAt,
    longestMinutes: usualSessionMinutes(sold),
    use: extraSessionUse(
      sold.map((session) => session.ordinal),
      extras.map(({ session }) => session),
    ),
  };
}

/** The class's extras in time order, with how many it may have and has used. */
export async function readClassExtraSessions(
  db: Pick<PrismaLike, "appointment" | "appointmentOccurrence">,
  classAppointmentId: string,
) {
  const { extras, lastSoldEndsAt, longestMinutes, use } =
    await readClassSessions(db, classAppointmentId);
  return {
    allowed: use.allowed,
    used: use.used,
    longestMinutes,
    lastSoldEndsAt,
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

const notAllowed = (message: string) =>
  new BookingRuleError("EXTRA_SESSION_NOT_ALLOWED", message);
const invalidTime = (message: string) =>
  new BookingRuleError("EVENT_TIME_INVALID", message, 400);
const notCancellable = (message: string) =>
  new BookingRuleError("SESSION_NOT_CANCELLABLE", message);

const seatedLearners = async (tx: Tx, classAppointmentId: string) =>
  (
    await tx.appointmentParticipant.findMany({
      where: { appointmentId: classAppointmentId, ...SOLD_LEARNER_SEAT },
      select: { userId: true },
    })
  ).map((seat) => seat.userId);

/** The bell both notices share. It opens the class, because an extra has no page of its own. */
const extraBell = (hosted: HostedClass, startsAt: Date) => {
  const plan = hosted.cls.classPlan;
  return {
    ...notificationScope(hosted.appointment.organizationId),
    appointmentId: hosted.appointment.id,
    appointmentType: EXTRA_KIND,
    consultantName: plan.expertProfile?.user.name ?? "Your host",
    consulteeName: "Participant",
    planTitle: planTitleOrSessionLabel(plan.title, "class"),
    dateTime: startsAt.toISOString(),
    dashboardUrl: appointmentItemHref(hosted.appointment.id),
  };
};

/** The expert and co-hosts who did not act themselves and are not learners here. */
const hostSideToTell = async (
  tx: Tx,
  hosted: HostedClass,
  told: readonly string[],
) => {
  const plan = hosted.cls.classPlan;
  const team = [
    plan.expertProfile?.user.id,
    ...(await collaboratorUserIds("class", plan.id, tx)),
  ];
  return [...new Set(team)].filter(
    (id): id is string => !!id && !told.includes(id),
  );
};

/** Adds the extra, or answers with the one already at that time; nothing is written when it refuses. */
export async function addClassExtraSession(args: {
  hosted: HostedClass;
  startsAt: Date;
  minutes: number;
  actorUserId: string;
  /** The zone a refusal names a time in. */
  viewer?: ViewerZone;
}): Promise<AddedExtraSession> {
  const { hosted, startsAt, minutes, actorUserId, viewer } = args;
  const classId = hosted.appointment.id;
  const { classPlan: plan } = hosted.cls;
  const hostProfileId = plan.expertProfileId;
  const endsAt = new Date(startsAt.getTime() + minutes * MINUTE_MS);
  const windows = [{ startsAt, endsAt }];
  const profiles = [
    ...(hostProfileId ? [hostProfileId] : []),
    ...(await acceptedCohostProfileIds("CLASS", plan.id)),
  ];
  const batch = hostBatchEntries(profiles, windows);

  const write = () =>
    prisma.$transaction(async (tx) => {
      await lockHostBatchInTx(tx, batch);
      await lockPlanForMove(tx, "CLASS", plan.id, profiles);
      const now = new Date();
      const learners = await seatedLearners(tx, classId);
      const clash = async () =>
        (await clashingAttendees(tx, classId, learners, windows)).size;
      const state = await readClassSessions(tx, classId);
      const same = state.extras.find(
        ({ session }) =>
          session.completionStatus === "SCHEDULED" &&
          session.startsAt.getTime() === startsAt.getTime() &&
          session.endsAt.getTime() === endsAt.getTime(),
      );
      if (same) return { ...answer(same, state.use, 0), bells: [] };

      await assertSoldClass(tx, hosted, learners.length);
      const { allowed, used, nextOrdinal } = state.use;
      if (used >= allowed) {
        throw new BookingRuleError(
          "EXTRA_SESSIONS_USED_UP",
          `This class has used ${used} of ${allowed} extra sessions. To teach more, open a new class.`,
        );
      }
      const refusal =
        extraSessionLengthRefusal(minutes, state.longestMinutes) ??
        extraSessionTimeRefusal({
          startsAt,
          lastSoldEndsAt: state.lastSoldEndsAt,
          now,
        });
      if (refusal) throw invalidTime(refusal);
      await assertTimesOpen(
        tx,
        { hosted, windows, viewer, withinHostHours: true, isNew: true },
        hostProfileId,
      );
      const attendeesWithClash = await clash();
      const added = await createExtra(tx, hosted, {
        ordinal: nextOrdinal,
        startsAt,
        endsAt,
        expertProfileId: hostProfileId,
      });
      await appendCreationHistory(
        tx,
        "OCCURRENCE",
        added.session.id,
        "SCHEDULED",
        {
          actorUserId,
          organizationId: hosted.appointment.organizationId,
          appointmentId: added.id,
          reason: "extra-session-added",
          at: now,
        },
      );
      await syncExtraSeats(tx, classId, now);

      const audiences = [
        learners.filter((id) => id !== actorUserId),
        await hostSideToTell(tx, hosted, [actorUserId, ...learners]),
      ].filter((userIds) => userIds.length > 0);
      const bells = [];
      for (const userIds of audiences) {
        const staged = await notifyAppointmentBooked(
          userIds,
          extraBell(hosted, startsAt),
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
        ...answer(added, { allowed, used: used + 1 }, attendeesWithClash),
        bells,
      };
    }, RETIME_TX_OPTIONS);

  const { withEventCheckoutLock, withAppointmentLock } = requestLockTiers();
  const { bells, ...result } = await withEventCheckoutLock(
    { appointmentType: "CLASS", eventId: hosted.cls.id },
    () => withAppointmentLock(classId, () => withHostSlotBatch(batch, write)),
  );
  await flushNotificationsAfter({ bells, emails: [] }, "class-extra-added");
  return result;
}

function answer(
  { id, session }: { id: string; session: ExtraSession },
  use: { allowed: number; used: number },
  attendeesWithClash: number,
): AddedExtraSession {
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

/** Published and sold; a class that has finished still is, and the 14 days bound it. */
async function assertSoldClass(
  tx: Tx,
  hosted: HostedClass,
  learners: number,
): Promise<void> {
  const cls = await tx.class.findUnique({
    where: { id: hosted.cls.id },
    select: { status: true },
  });
  if (cls?.status !== "SCHEDULED" && cls?.status !== "COMPLETED") {
    throw notAllowed("Only a published class can have extra sessions.");
  }
  if (learners === 0) {
    throw notAllowed(
      "Extra sessions are for a class that has at least one learner.",
    );
  }
}

async function createExtra(
  tx: Tx,
  hosted: HostedClass,
  session: {
    ordinal: number;
    startsAt: Date;
    endsAt: Date;
    expertProfileId: string | null;
  },
): Promise<{ id: string; session: ExtraSession }> {
  try {
    const { id, occurrences } = await tx.appointment.create({
      data: {
        appointmentType: EXTRA_KIND,
        extraOfAppointmentId: hosted.appointment.id,
        organizationId: hosted.appointment.organizationId,
        occurrences: { create: { ...session, isTentative: false } },
      },
      select: { id: true, occurrences: { select: EXTRA_SESSION_SELECT } },
    });
    return { id, session: occurrences[0] };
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

/** Cancels an extra that has not started, which gives its place back; a second cancel answers the same. */
export async function cancelClassExtraSession(args: {
  hosted: HostedClass;
  extraId: string;
  actorUserId: string;
  /** Moderation ends it with its host's account; absent, the host side cancelled. */
  byStaff?: true;
}): Promise<{ extraId: string; allowed: number; used: number }> {
  const { hosted, extraId, actorUserId, byStaff } = args;
  const classId = hosted.appointment.id;

  const write = async (tx: Tx) => {
    const now = new Date();
    const before = await readClassSessions(tx, classId);
    const extra = before.extras.find(({ id }) => id === extraId);
    if (!extra) {
      throw notCancellable("That extra session isn't part of this class.");
    }
    const { session } = extra;
    if (session.completionStatus === "CANCELLED") {
      return { use: before.use, staged: null };
    }
    const moved = await transitionOccurrenceCompletion(tx, {
      actorUserId,
      organizationId: hosted.appointment.organizationId,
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
    const learners = (await seatedLearners(tx, classId)).filter(
      (id) => id !== actorUserId,
    );
    const team = await hostSideToTell(tx, hosted, [actorUserId, ...learners]);
    const goesAhead = "The class itself goes ahead as planned";
    const bell = {
      ...extraBell(hosted, session.startsAt),
      reason: byStaff ? "MODERATION" : goesAhead,
      cancelledBy: byStaff ? ("system" as const) : ("consultant" as const),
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
            cancelledBy: byStaff ? "Familiarise" : bell.consultantName,
            reason: byStaff ? "Account moderation" : goesAhead,
            dashboardUrl: bell.dashboardUrl,
          })
        : [];
    return {
      use: (await readClassSessions(tx, classId)).use,
      staged: { bells: staged.map((r) => r.staged), rows: emails },
    };
  };

  const { withAppointmentLock } = requestLockTiers();
  const { use, staged } = await withAppointmentLock(classId, () =>
    prisma.$transaction(write, RETIME_TX_OPTIONS),
  );
  if (staged) {
    await flushNotificationsAfter(
      {
        bells: staged.bells,
        emails: [{ rows: staged.rows, emailType: "APPOINTMENT_CANCELLED" }],
      },
      "class-extra-cancelled",
    );
  }
  return { extraId, allowed: use.allowed, used: use.used };
}
