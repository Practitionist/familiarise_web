/** The notices of an extra session that will not run, and the end of a plan's extras when its money went back. */
import { stageAppointmentCancelledEmail } from "@/lib/email/senders/booking";
import type { StagedRecipientEmail } from "@/lib/email/send-to-recipients";
import { planTitleOrSessionLabel } from "@/lib/novu/humanize";
import type { StagedTrigger } from "@/lib/novu/outbox";
import { appointmentItemHref } from "@/lib/novu/resolve-href";
import { notifyAppointmentCancelled } from "@/lib/novu/service";
import { notificationScope } from "@/lib/novu/workflows";
import type { Tx } from "@/lib/prisma";
import { readExtraParent, type ExtraParent } from "./extra-session-parent";
import { cancelExtrasAhead } from "./transitions";

/** The bell every notice shares. It opens the class or plan, because an extra has no page of its own. */
export const extraBell = (parent: ExtraParent, startsAt: Date) => {
  const { plan, appointmentId } = parent;
  return {
    ...notificationScope(parent.organizationId),
    appointmentId,
    appointmentType: "EXTRA_SESSION" as const,
    expertName: plan.expertProfile?.user.name ?? "Your host",
    learnerName: "Participant",
    planTitle: planTitleOrSessionLabel(plan.title, parent.kind),
    dateTime: startsAt.toISOString(),
    dashboardUrl: appointmentItemHref(appointmentId),
  };
};

/** Learners get the required bell and email; the host side only the bell. The caller sends what it staged. */
export async function stageExtraCancelled(
  tx: Tx,
  parent: ExtraParent,
  extra: {
    id: string;
    startsAt: Date;
    learners: string[];
    hostSide: string[];
    /** Null when the host side cancelled it; else the reason our staff or a rule gives, for the bell and the email. */
    byPlatform: { bell: string; email: string } | null;
    /** The reason when the host cancelled it. */
    hostReason?: string;
  },
): Promise<{
  bells: Array<StagedTrigger | undefined>;
  rows: StagedRecipientEmail[];
}> {
  const { id, startsAt, learners, hostSide, byPlatform } = extra;
  const reason = extra.hostReason;
  const bell = {
    ...extraBell(parent, startsAt),
    reason: byPlatform?.bell ?? reason,
    cancelledBy: byPlatform ? ("system" as const) : ("expert" as const),
  };
  const opts = {
    tx,
    deferAttempt: true,
    entityRef: `appointment:${id}`,
    dedupeKey: `extra-cancelled:${id}`,
  };
  const toLearners =
    learners.length > 0
      ? await notifyAppointmentCancelled(learners, bell, {
          ...opts,
          required: {
            kind: byPlatform ? "CANCELLED_BY_STAFF" : "CANCELLED_BY_HOST",
            recipients: learners,
          },
        })
      : [];
  const toHostSide =
    hostSide.length > 0
      ? await notifyAppointmentCancelled(hostSide, bell, opts)
      : [];
  const rows =
    learners.length > 0
      ? await stageAppointmentCancelledEmail(tx, {
          appointmentId: id,
          userIds: learners,
          attendeeUserIds: learners,
          onCalendar: true,
          requiredFor: learners,
          startsAt,
          cancelledBy: byPlatform ? "Familiarise" : bell.expertName,
          reason: byPlatform?.email ?? reason,
          dashboardUrl: bell.dashboardUrl,
        })
      : [];
  return { bells: [...toLearners, ...toHostSide].map((r) => r.staged), rows };
}

const PAID_BACK = "The payment for the plan went back";

/**
 * Cancels a mentorship's extras still ahead once its payment went back in full or was lost to the bank, and tells the
 * learner and the expert. Staged with the caller's commit, so the outbox relay delivers it; with none ahead it costs
 * one read. A class keeps its extras for its other learners.
 */
export async function endExtrasOfPaidBackPlan(
  tx: Tx,
  appointmentId: string,
  { at, actorUserId = null }: { at: Date; actorUserId?: string | null },
): Promise<void> {
  const ahead = await tx.appointmentOccurrence.findMany({
    where: {
      appointment: { extraOfAppointmentId: appointmentId },
      completionStatus: "SCHEDULED",
      isTentative: false,
      deletedAt: null,
      startsAt: { gt: at },
    },
    select: { appointmentId: true, startsAt: true },
  });
  if (ahead.length === 0) return;
  const parent = await readExtraParent(appointmentId, tx);
  if (parent?.kind !== "mentorship") return;
  await cancelExtrasAhead(tx, appointmentId, {
    actorUserId,
    organizationId: parent.organizationId,
    reason: "plan-paid-back",
    at,
  });
  // The refund already ended the learner's place, so it is read whatever its status.
  const seats = await tx.appointmentParticipant.findMany({
    where: { appointmentId, role: "LEARNER" },
    select: { userId: true },
  });
  const expert = parent.plan.expertProfile?.user.id;
  for (const extra of ahead) {
    await stageExtraCancelled(tx, parent, {
      id: extra.appointmentId,
      startsAt: extra.startsAt,
      learners: seats.map((seat) => seat.userId),
      hostSide: expert ? [expert] : [],
      byPlatform: { bell: PAID_BACK, email: PAID_BACK },
    });
  }
}
