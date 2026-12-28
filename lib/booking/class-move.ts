/**
 * The one commit of a host's move of a sold class's sessions, shared by the
 * whole-series move and the move of chosen sessions. Sessions move in place
 * (ordinal, Meeting and recordings stay attached); the host and ACCEPTED
 * co-hosts must be free at every new time, which must sit inside each
 * co-host's published hours; attendees busy then are flagged, never blocking.
 * A move is not a cancel, so it is never a host miss.
 *
 * Lock order: event checkout → appointment → host + co-host slot batch, then
 * the plan row as the transaction's first row lock.
 */
import type { Prisma } from "@prisma/client";

import { followClassSessions } from "@/lib/booking/allocation/event-data";
import { stageNoticesForFreedWindows } from "@/lib/booking/backup-interest";
import prisma, { type Tx } from "@/lib/prisma";
import { isExclusionViolation } from "@/lib/db/pg-errors";
import { collaboratorUserIds } from "@/lib/collaborators/recipients";
import { stageAppointmentRescheduledEmail } from "@/lib/email/senders/booking";
import { planTitleOrSessionLabel } from "@/lib/novu/humanize";
import type { StagedTrigger } from "@/lib/novu/outbox";
import { appointmentItemHref, notificationHref } from "@/lib/novu/resolve-href";
import { notifyAppointmentRescheduled } from "@/lib/novu/service";
import { flushNotificationsAfter } from "@/lib/novu/stage-then-attempt";
import { notificationScope } from "@/lib/novu/workflows";
import { recomputeEarningsHold } from "@/lib/payments/payouts/earnings-hold";
import type { ViewerZone } from "@/lib/time/viewer-zone";
import { requestLockTiers } from "@/utils/appointmentlock";
import { seatHoldingParticipant } from "@/utils/scheduling-engine/occupancyPolicy";
import { BookingRuleError } from "./booking-rule-error";
import { assertClassDailyCap } from "./class-daily-cap";
import {
  verifyCohostsFreeForMove,
  verifyHostFreeForMove,
  verifyWithinHostHours,
  type HostedClass,
} from "./class-sessions";
import {
  acceptedCohostProfileIds,
  hostBatchEntries,
  lockHostBatchInTx,
  lockPlanForMove,
  withHostSlotBatch,
} from "./host-slot-batch";
import {
  attendeeClashes,
  RETIME_TX_OPTIONS,
  splitByClash,
} from "./retime-leave";
import { transitionOccurrenceCompletion } from "./transitions";

export type MovableSession = {
  id: string;
  startsAt: Date;
  endsAt: Date;
  expertProfileId: string | null;
};
export type SessionWindow = {
  session: MovableSession;
  startsAt: Date;
  endsAt: Date;
};

export const CLASS_CHANGED_MEANWHILE =
  "This class changed while you were moving it. Refresh and try again.";

/** The live, confirmed sessions a move may touch, before its own 24-hour rule. */
export const MOVABLE_SESSION_WHERE = {
  deletedAt: null,
  completionStatus: "SCHEDULED",
  isTentative: false,
} satisfies Prisma.AppointmentOccurrenceWhereInput;

export const MOVABLE_SESSION_SELECT = {
  id: true,
  startsAt: true,
  endsAt: true,
  expertProfileId: true,
} satisfies Prisma.AppointmentOccurrenceSelect;

export function moveRefusal(message: string): BookingRuleError {
  return new BookingRuleError("RETIME_NOT_ALLOWED", message);
}

/** Each session at its new start with its own length, earliest new start first; refuses two that overlap. */
export function windowsOf(
  moves: readonly { session: MovableSession; startsAt: Date }[],
): SessionWindow[] {
  const windows = moves
    .map(({ session, startsAt }) => ({
      session,
      startsAt,
      endsAt: new Date(
        startsAt.getTime() +
          (session.endsAt.getTime() - session.startsAt.getTime()),
      ),
    }))
    .sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());
  if (windows.some((w, i) => i > 0 && w.startsAt < windows[i - 1].endsAt)) {
    throw new BookingRuleError(
      "EVENT_TIME_INVALID",
      "Two of the new times overlap. Space the sessions apart.",
      400,
    );
  }
  return windows;
}

/** What a group of attendees may do about a move, as its notice says. */
interface MoveAudience {
  userIds: string[];
  /** The whole class may be left with a full refund until then. */
  leaveBy?: Date;
  /** A moved session's own share may be taken back until it starts. */
  shareBack?: true;
}

export interface ClassMove<Outcome> {
  hosted: HostedClass;
  windows: readonly SessionWindow[];
  actorUserId: string;
  /** The zone a refusal names a time in. */
  viewer?: ViewerZone;
  /** The instant the door judged its sessions at; absent, the one after the locks. */
  now?: Date;
  /** Refuses unless the class and the sessions read before the locks may still move. */
  assertMovable: (tx: Tx, now: Date) => Promise<{ schedulingTimezone: string }>;
  /** The history reason of one moved session. */
  reasonOf: (session: MovableSession) => string;
  /** The id the first moved session's history row takes, so a retry of this operation finds the move. */
  operationId?: string | null;
  /** Whether the rows carry `movedAt`, which prices a later whole-class leave. */
  stampMovedAt: boolean;
  /** Only the listed sessions moved, so the notice says the others stay. */
  onlySessions?: true;
  capAdvice: string;
  /** Opens what attendees may do, and answers who is told what. */
  offer: (
    tx: Tx,
    now: Date,
    seatUserIds: string[],
  ) => Promise<{ audiences: MoveAudience[]; outcome: Outcome }>;
  flushTag: string;
}

/**
 * Lifts the moving rows out of the overlap constraint, so a session may take
 * another's old time, then confirms each at its new time with one history row
 * naming the actor. Every write names the time it read and must match its
 * row, so a stale move changes nothing.
 */
async function confirmMovedSessions(
  tx: Tx,
  appointmentId: string,
  move: Pick<
    ClassMove<unknown>,
    "windows" | "reasonOf" | "stampMovedAt" | "operationId"
  >,
  now: Date,
  actor: { actorUserId: string; organizationId: string | null },
): Promise<void> {
  const { windows } = move;
  const lifted = await tx.appointmentOccurrence.updateMany({
    where: {
      appointmentId,
      ...MOVABLE_SESSION_WHERE,
      OR: windows.map(({ session }) => ({
        id: session.id,
        startsAt: session.startsAt,
      })),
    },
    data: { isTentative: true },
  });
  if (lifted.count !== windows.length)
    throw moveRefusal(CLASS_CHANGED_MEANWHILE);
  try {
    for (const [index, { session, startsAt, endsAt }] of windows.entries()) {
      const confirmed = await transitionOccurrenceCompletion(tx, {
        ...actor,
        reason: move.reasonOf(session),
        historyId: (index === 0 && move.operationId) || undefined,
        appointmentId,
        at: now,
        where: {
          id: session.id,
          appointmentId,
          startsAt: session.startsAt,
          isTentative: true,
          deletedAt: null,
        },
        to: "SCHEDULED",
        fromIn: ["SCHEDULED"],
        data: {
          startsAt,
          endsAt,
          isTentative: false,
          ...(move.stampMovedAt ? { movedAt: now } : {}),
        },
        allowZero: true,
      });
      if (confirmed !== 1) throw moveRefusal(CLASS_CHANGED_MEANWHILE);
    }
  } catch (error) {
    if (isExclusionViolation(error)) {
      throw new BookingRuleError(
        "SCHEDULE_CONFLICT",
        "One of the new times conflicts with another confirmed session on your calendar.",
        409,
      );
    }
    throw error;
  }
}

/** Checks, moves and tells in one transaction; nothing is written or staged when it refuses. */
export async function commitClassMove<Outcome>(
  move: ClassMove<Outcome>,
): Promise<{ attendeesWithClash: number; outcome: Outcome }> {
  const { hosted, windows, actorUserId } = move;
  const appointmentId = hosted.appointment.id;
  const plan = hosted.cls.classPlan;
  const hostProfileId =
    windows[0].session.expertProfileId ?? plan.expertProfileId;
  const profiles = [
    ...(hostProfileId ? [hostProfileId] : []),
    ...(await acceptedCohostProfileIds("CLASS", plan.id)),
  ];
  const dashboardUrl = notificationHref(
    hosted.appointment.organizationId,
    "appointments",
  );
  // The seat holders' notice links to the booking itself.
  const bookingUrl = appointmentItemHref(appointmentId);
  const moves = windows.map((w) => ({
    from: w.session.startsAt,
    to: w.startsAt,
  }));
  const batch = hostBatchEntries(
    profiles,
    windows.map(({ startsAt, endsAt }) => ({ startsAt, endsAt })),
  );

  // Both lock tiers share one deadline, minted when the door starts acquiring.
  const { withEventCheckoutLock, withAppointmentLock } = requestLockTiers();
  const commit = () =>
    prisma.$transaction(async (tx) => {
      await lockHostBatchInTx(tx, batch);
      await lockPlanForMove(tx, "CLASS", plan.id, profiles);
      const now = move.now ?? new Date();
      const { schedulingTimezone } = await move.assertMovable(tx, now);
      await assertTimesOpen(tx, move, hostProfileId);
      await assertClassDailyCap(
        tx,
        appointmentId,
        {
          movingIds: windows.map(({ session }) => session.id),
          starts: windows.map(({ startsAt }) => startsAt),
        },
        schedulingTimezone,
        move.capAdvice,
      );
      await confirmMovedSessions(tx, appointmentId, move, now, {
        actorUserId,
        organizationId: hosted.appointment.organizationId,
      });
      await followClassSessions(tx, hosted.cls.id);
      for (const profileId of profiles) {
        await stageNoticesForFreedWindows(
          tx,
          profileId,
          windows.map(({ session }) => session),
          now,
        );
      }

      const seats = await tx.appointmentParticipant.findMany({
        where: { appointmentId, ...seatHoldingParticipant(now) },
        select: { userId: true },
      });
      const seatUserIds = seats.map((s) => s.userId);
      const clashing = await clashingAttendees(
        tx,
        appointmentId,
        seatUserIds,
        windows,
      );
      const { audiences, outcome } = await move.offer(tx, now, seatUserIds);
      await recomputeEarningsHold(tx, appointmentId);

      const groups = audiences.flatMap(({ userIds, ...may }) =>
        splitByClash(
          userIds.filter((id) => id !== actorUserId),
          clashing,
        ).map((group) => ({ ...group, ...may })),
      );
      const moved = {
        ...notificationScope(hosted.appointment.organizationId),
        appointmentId,
        outcome: "MOVED" as const,
        oldDateTime: moves[0].from.toISOString(),
        newDateTime: moves[0].to.toISOString(),
        appointmentType: "class" as const,
        expertName: plan.expertProfile?.user.name ?? "Your host",
        learnerName: "Participant",
        planTitle: planTitleOrSessionLabel(plan.title, "class"),
        dashboardUrl,
        ...(move.onlySessions ? { onlySessions: true as const } : {}),
      };
      const listed = moves.map((m) => ({
        from: m.from.toISOString(),
        to: m.to.toISOString(),
      }));
      const bells: Array<StagedTrigger | undefined> = [];
      for (const { userIds, clash, leaveBy, shareBack } of groups) {
        const staged = await notifyAppointmentRescheduled(
          userIds,
          {
            ...moved,
            dashboardUrl: bookingUrl,
            moves: listed,
            ...(leaveBy ? { leaveBy: leaveBy.toISOString() } : {}),
            ...(shareBack ? { shareBack } : {}),
            clash,
          },
          {
            tx,
            deferAttempt: true,
            required: { kind: "SERIES_MOVED", recipients: userIds },
          },
        );
        bells.push(...staged.map((r) => r.staged));
      }
      // The host and the plan's team hear of a move someone else made.
      const hostSide = [
        plan.expertProfile?.user.id,
        ...(await collaboratorUserIds("class", plan.id, tx)),
      ].filter(
        (id): id is string =>
          !!id && id !== actorUserId && !seatUserIds.includes(id),
      );
      if (hostSide.length > 0) {
        const staged = await notifyAppointmentRescheduled(
          [...new Set(hostSide)],
          { ...moved, ...(move.onlySessions ? { moves: listed } : {}) },
          { tx, deferAttempt: true },
        );
        bells.push(...staged.map((r) => r.staged));
      }
      return { groups, bells, attendeesWithClash: clashing.size, outcome };
    }, RETIME_TX_OPTIONS);
  const result = await withEventCheckoutLock(
    { appointmentType: "CLASS", eventId: hosted.cls.id },
    () =>
      withAppointmentLock(appointmentId, () =>
        withHostSlotBatch(batch, commit),
      ),
  );

  const emails = await Promise.all(
    result.groups.map(({ userIds, clash, leaveBy, shareBack }) =>
      stageAppointmentRescheduledEmail(prisma, {
        appointmentId,
        userIds,
        attendeeUserIds: userIds,
        outcome: "MOVED",
        appointmentType: "class",
        oldStartsAt: moves[0].from,
        newStartsAt: moves[0].to,
        moves,
        leaveBy,
        shareBack,
        onlySessions: move.onlySessions,
        clash,
        proposedBy: plan.expertProfile?.user.name ?? undefined,
        requiredFor: userIds,
        dashboardUrl: bookingUrl,
      }).catch(() => []),
    ),
  );
  await flushNotificationsAfter(
    {
      bells: result.bells,
      emails: [{ rows: emails.flat(), emailType: "APPOINTMENT_RESCHEDULED" }],
    },
    move.flushTag,
  );
  return {
    attendeesWithClash: result.attendeesWithClash,
    outcome: result.outcome,
  };
}

/** Co-hosts free and open, the host open to anyone else who moves it, and the host free, at every new time. */
export async function assertTimesOpen(
  tx: Tx,
  move: Pick<ClassMove<unknown>, "hosted" | "viewer" | "actorUserId"> & {
    windows: readonly { startsAt: Date; endsAt: Date }[];
  },
  hostProfileId: string | null,
): Promise<void> {
  const appointmentId = move.hosted.appointment.id;
  const plan = move.hosted.cls.classPlan;
  const windows = [...move.windows];
  await verifyCohostsFreeForMove(tx, {
    planType: "CLASS",
    planId: plan.id,
    windows,
    appointmentId,
    viewer: move.viewer,
  });
  if (!hostProfileId) return;
  // Only the plan's expert may move a session outside published hours.
  if (move.actorUserId !== plan.expertProfile?.user.id) {
    await verifyWithinHostHours(tx, {
      expertProfileId: hostProfileId,
      windows,
      actorUserId: move.actorUserId,
      viewer: move.viewer,
    });
  }
  for (const { startsAt, endsAt } of windows) {
    await verifyHostFreeForMove(tx, {
      expertProfileId: hostProfileId,
      expertUserId: plan.expertProfile?.user.id ?? "",
      startsAt,
      endsAt,
      appointmentId,
    });
  }
}

/** The attendees who already hold another booking at one of the new times. */
export async function clashingAttendees(
  db: Parameters<typeof attendeeClashes>[0],
  appointmentId: string,
  seatUserIds: string[],
  windows: readonly { startsAt: Date; endsAt: Date }[],
): Promise<Set<string>> {
  const clashing = new Set<string>();
  for (const { startsAt, endsAt } of windows) {
    for (const userId of await attendeeClashes(db, appointmentId, seatUserIds, {
      startsAt,
      endsAt,
    })) {
      clashing.add(userId);
    }
  }
  return clashing;
}

/** How many of the class's seat holders now hold another booking at these times; what a repeated move answers. */
export async function countSeatClashes(
  appointmentId: string,
  windows: readonly { startsAt: Date; endsAt: Date }[],
): Promise<number> {
  const seats = await prisma.appointmentParticipant.findMany({
    where: { appointmentId, ...seatHoldingParticipant(new Date()) },
    select: { userId: true },
  });
  const clashing = await clashingAttendees(
    prisma,
    appointmentId,
    seats.map((s) => s.userId),
    windows,
  );
  return clashing.size;
}
