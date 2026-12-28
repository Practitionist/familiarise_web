/**
 * Re-timing a published webinar: the host picks the new date in one step. The
 * session row moves in place (its Meeting and recordings stay attached) and is
 * stamped `movedAt`; the host and ACCEPTED co-hosts must be free at the new
 * time and it must sit inside each co-host's published hours, and inside the
 * host's own when their organisation moves it; attendees busy then are flagged
 * but never block it, and every seat bought before the move may leave with a
 * full refund until `retimeDeadlineAt`.
 * A webinar its host confirmedly missed gets its new date here too: that
 * replaces the missed session (`webinar-new-date.ts`) and spends no move.
 *
 * Lock order: event checkout → appointment → host + co-host slot batch, then
 * the plan row as the transaction's first row lock.
 */
import prisma, { type Tx } from "@/lib/prisma";
import { isExclusionViolation } from "@/lib/db/pg-errors";
import { recomputeEarningsHold } from "@/lib/payments/payouts/earnings-hold";
import { requestLockTiers } from "@/utils/appointmentlock";
import { notifyAppointmentRescheduled } from "@/lib/novu/service";
import type { StagedTrigger } from "@/lib/novu/outbox";
import { flushNotificationsAfter } from "@/lib/novu/stage-then-attempt";
import { stageAppointmentRescheduledEmail } from "@/lib/email/senders/booking";
import { notificationScope } from "@/lib/novu/workflows";
import { appointmentItemHref } from "@/lib/novu/resolve-href";
import { planTitleOrSessionLabel } from "@/lib/novu/humanize";
import { SCHEDULING_INTERVAL_MS } from "@/lib/appointments/occurrences";
import { seatHoldingParticipant } from "@/utils/scheduling-engine/occupancyPolicy";
import type { ViewerZone } from "@/lib/time/viewer-zone";
import { stageNoticesForFreedWindows } from "./backup-interest";
import { BookingRuleError } from "./booking-rule-error";
import { isTooSoonFor, RESCHEDULE_MIN_LEAD_HOURS } from "./lead-time";
import { transitionOccurrenceCompletion } from "./transitions";
import { collaboratorUserIds } from "@/lib/collaborators/recipients";
import {
  acceptedCohostProfileIds,
  hostBatchEntries,
  lockHostBatchInTx,
  lockPlanForMove,
  withHostSlotBatch,
} from "./host-slot-batch";
import {
  verifyCohostsFreeForMove,
  verifyHostFreeForMove,
  verifyWithinHostHours,
} from "./class-sessions";
import { claimEventMove } from "./event-move-limit";
import { hadNewDate } from "./misses";
import { placeNewDate, readMissedWebinar } from "./webinar-new-date";
import {
  attendeeClashes,
  extendRetimeLeave,
  RETIME_TX_OPTIONS,
  retimeLeaveUntil,
  splitByClash,
} from "./retime-leave";

export type RetimeResult = {
  occurrenceId: string;
  startsAt: Date;
  endsAt: Date;
  retimeDeadlineAt: Date;
  /** Attendees who already hold another booking at the new time. */
  attendeesWithClash: number;
};

function refuse(
  code: "RETIME_NOT_ALLOWED" | "RETIME_TOO_SOON",
  message: string,
): BookingRuleError {
  return new BookingRuleError(code, message);
}

/** Moves the live session's own row, spending one of the webinar's moves. */
async function moveInPlace(
  tx: Tx,
  args: {
    appointmentId: string;
    organizationId: string | null;
    session: { id: string; startsAt: Date };
    startsAt: Date;
    endsAt: Date;
    reason: string | null;
    actorUserId: string;
    now: Date;
  },
): Promise<string> {
  const { appointmentId, session, startsAt, endsAt, now } = args;
  let moved;
  try {
    // Same status, new time: the helper writes the history row.
    moved = await transitionOccurrenceCompletion(tx, {
      actorUserId: args.actorUserId,
      reason: args.reason,
      organizationId: args.organizationId,
      appointmentId,
      at: now,
      where: {
        id: session.id,
        appointmentId,
        deletedAt: null,
        startsAt: session.startsAt,
      },
      to: "SCHEDULED",
      fromIn: ["SCHEDULED"],
      data: { startsAt, endsAt, movedAt: now },
      allowZero: true,
    });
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
  if (moved === 0) {
    throw refuse(
      "RETIME_NOT_ALLOWED",
      "This webinar changed while you were moving it. Refresh and try again.",
    );
  }
  return session.id;
}

/** Moves a webinar's one live session to `startsAt`, or sets the new date of a missed one, keeping its length. */
export async function retimeWebinar(args: {
  appointmentId: string;
  startsAt: Date;
  actorUserId: string;
  /** The zone a refusal names the time in. */
  viewer?: ViewerZone;
}): Promise<RetimeResult> {
  const { appointmentId, startsAt } = args;
  // join-loading: allow write-path read (retime POST); joining it is a separate, named decision
  const pre = await prisma.appointment.findUnique({
    where: { id: appointmentId },
    select: {
      organizationId: true,
      webinar: {
        select: {
          id: true,
          status: true,
          webinarPlan: {
            select: {
              id: true,
              title: true,
              expertProfileId: true,
              expertProfile: {
                select: { user: { select: { id: true, name: true } } },
              },
            },
          },
        },
      },
      occurrences: {
        where: {
          deletedAt: null,
          completionStatus: "SCHEDULED",
          isTentative: false,
        },
        orderBy: { startsAt: "asc" },
        select: {
          id: true,
          startsAt: true,
          endsAt: true,
          expertProfileId: true,
        },
      },
    },
  });
  const webinar = pre?.webinar;
  const upcoming = pre?.occurrences[0];
  const missed =
    webinar && !upcoming
      ? await readMissedWebinar(prisma, appointmentId)
      : null;
  const session = upcoming ?? missed;
  if (!pre || !webinar || webinar.status !== "SCHEDULED" || !session) {
    throw refuse(
      "RETIME_NOT_ALLOWED",
      "Only a published webinar with an upcoming session can be moved.",
    );
  }
  const now = new Date();
  // The one reschedule boundary: a start at or inside 24 hours is too soon.
  const tooSoon = (at: Date) =>
    isTooSoonFor("reschedule", { settled: true }, at.getTime(), now.getTime());
  if (!missed && tooSoon(session.startsAt)) {
    throw refuse(
      "RETIME_TOO_SOON",
      `A webinar can't be moved within ${RESCHEDULE_MIN_LEAD_HOURS} hours of its start. Cancel it instead — everyone is refunded in full.`,
    );
  }
  if (startsAt.getTime() === session.startsAt.getTime()) {
    throw refuse(
      "RETIME_NOT_ALLOWED",
      "This webinar is already at that time. Pick another.",
    );
  }
  if (tooSoon(startsAt) || startsAt.getTime() % SCHEDULING_INTERVAL_MS !== 0) {
    throw refuse(
      "RETIME_TOO_SOON",
      `Pick a new time on the half hour, at least ${RESCHEDULE_MIN_LEAD_HOURS} hours away.`,
    );
  }
  const endsAt = new Date(
    startsAt.getTime() +
      (session.endsAt.getTime() - session.startsAt.getTime()),
  );
  const plan = webinar.webinarPlan;
  const hostProfileId = session.expertProfileId ?? plan.expertProfileId;
  const profiles = [
    ...(hostProfileId ? [hostProfileId] : []),
    ...(await acceptedCohostProfileIds("WEBINAR", plan.id)),
  ];

  const dashboardUrl = appointmentItemHref(appointmentId);
  // Both lock tiers share one deadline, minted when the door starts acquiring.
  const { withEventCheckoutLock, withAppointmentLock } = requestLockTiers();
  const result = await withEventCheckoutLock(
    { appointmentType: "WEBINAR", eventId: webinar.id },
    () =>
      withAppointmentLock(appointmentId, () =>
        withHostSlotBatch(
          hostBatchEntries(profiles, [{ startsAt, endsAt }]),
          () =>
            prisma.$transaction(async (tx) => {
              await lockHostBatchInTx(
                tx,
                hostBatchEntries(profiles, [{ startsAt, endsAt }]),
              );
              await lockPlanForMove(tx, "WEBINAR", plan.id, profiles);
              // The limit answers first; a new date for a missed webinar spends no move.
              const reason = missed
                ? null
                : await claimEventMove(tx, "webinar", appointmentId);
              await verifyCohostsFreeForMove(tx, {
                planType: "WEBINAR",
                planId: plan.id,
                windows: [{ startsAt, endsAt }],
                appointmentId,
                viewer: args.viewer,
              });
              if (hostProfileId) {
                // Only the plan's expert may move it outside published hours.
                if (args.actorUserId !== plan.expertProfile?.user.id) {
                  await verifyWithinHostHours(tx, {
                    expertProfileId: hostProfileId,
                    windows: [{ startsAt, endsAt }],
                    actorUserId: args.actorUserId,
                    viewer: args.viewer,
                  });
                }
                await verifyHostFreeForMove(tx, {
                  expertProfileId: hostProfileId,
                  expertUserId: plan.expertProfile?.user.id ?? "",
                  startsAt,
                  endsAt,
                  appointmentId,
                });
              }
              const seats = await tx.appointmentParticipant.findMany({
                where: {
                  appointmentId,
                  ...seatHoldingParticipant(now),
                },
                select: { userId: true },
              });
              const seatUserIds = seats.map((s) => s.userId);
              const clashing = new Set(
                await attendeeClashes(tx, appointmentId, seatUserIds, {
                  startsAt,
                  endsAt,
                }),
              );
              const occurrenceId = missed
                ? await placeNewDate(tx, {
                    appointmentId,
                    organizationId: pre.organizationId,
                    missed,
                    startsAt,
                    endsAt,
                    actorUserId: args.actorUserId,
                    now,
                  })
                : await moveInPlace(tx, {
                    appointmentId,
                    organizationId: pre.organizationId,
                    session,
                    reason,
                    startsAt,
                    endsAt,
                    actorUserId: args.actorUserId,
                    now,
                  });
              const retimeDeadlineAt = await extendRetimeLeave(
                tx,
                "webinar",
                webinar.id,
                // A buyer the host already missed once may leave until the new webinar starts.
                missed || (await hadNewDate(tx, appointmentId))
                  ? startsAt
                  : retimeLeaveUntil(now, startsAt),
              );
              await recomputeEarningsHold(tx, appointmentId);
              for (const profileId of profiles) {
                await stageNoticesForFreedWindows(
                  tx,
                  profileId,
                  [session],
                  [{ startsAt, endsAt }],
                  now,
                );
              }
              // The bells commit with the move; a crash after commit loses none.
              const groups = splitByClash(
                seatUserIds.filter((id) => id !== args.actorUserId),
                clashing,
              );
              const movedNotice = {
                ...notificationScope(pre.organizationId),
                appointmentId,
                outcome: "MOVED" as const,
                oldDateTime: session.startsAt.toISOString(),
                newDateTime: startsAt.toISOString(),
                appointmentType: "webinar" as const,
                expertName: plan.expertProfile?.user.name ?? "Your host",
                learnerName: "Participant",
                planTitle: planTitleOrSessionLabel(plan.title, "webinar"),
                dashboardUrl,
              };
              const bells: Array<StagedTrigger | undefined> = [];
              for (const group of groups) {
                const staged = await notifyAppointmentRescheduled(
                  group.userIds,
                  {
                    ...movedNotice,
                    leaveBy: retimeDeadlineAt.toISOString(),
                    clash: group.clash,
                  },
                  {
                    tx,
                    deferAttempt: true,
                    required: {
                      kind: "EVENT_MOVED",
                      recipients: group.userIds,
                    },
                  },
                );
                bells.push(...staged.map((r) => r.staged));
              }
              // The plan's team hears of a move someone else made, with no leave offer.
              const team = (
                await collaboratorUserIds("webinar", plan.id, tx)
              ).filter(
                (id) => id !== args.actorUserId && !seatUserIds.includes(id),
              );
              if (team.length > 0) {
                const staged = await notifyAppointmentRescheduled(
                  team,
                  movedNotice,
                  {
                    tx,
                    deferAttempt: true,
                  },
                );
                bells.push(...staged.map((r) => r.staged));
              }
              return {
                occurrenceId,
                groups,
                bells,
                attendeesWithClash: clashing.size,
                retimeDeadlineAt,
              };
            }, RETIME_TX_OPTIONS),
        ),
      ),
  );

  // Rendering stays outside the transaction; the bells above already committed.
  const emails = await Promise.all(
    result.groups.map((group) =>
      stageAppointmentRescheduledEmail(prisma, {
        appointmentId,
        userIds: group.userIds,
        outcome: "MOVED",
        appointmentType: "webinar",
        oldStartsAt: session.startsAt,
        newStartsAt: startsAt,
        leaveBy: result.retimeDeadlineAt,
        clash: group.clash,
        proposedBy: plan.expertProfile?.user.name ?? undefined,
        requiredFor: group.userIds,
        dashboardUrl,
      }).catch(() => []),
    ),
  );
  await flushNotificationsAfter(
    {
      bells: result.bells,
      emails: [{ rows: emails.flat(), emailType: "APPOINTMENT_RESCHEDULED" }],
    },
    "event-retime",
  );

  return {
    occurrenceId: result.occurrenceId,
    startsAt,
    endsAt,
    retimeDeadlineAt: result.retimeDeadlineAt,
    attendeesWithClash: result.attendeesWithClash,
  };
}
