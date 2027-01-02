import type { Tx } from "@/lib/prisma";
import { notifyAppointmentCancelled } from "@/lib/novu";
import type { StagedNotificationBundle } from "@/lib/novu/stage-then-attempt";
import { notificationScope } from "@/lib/novu/workflows";
import { notificationHref } from "@/lib/novu/resolve-href";
import { planTitleOrSessionLabel } from "@/lib/novu/humanize";
import { stageAppointmentCancelledEmailOrAbort } from "@/lib/email/senders/booking";

/**
 * A host removed the seat: the attendee is told whatever their switches say, and where the refund owed goes. Staged in
 * the removal's transaction, which a notice that can't be written or rendered rolls back.
 */
export async function stageSeatRemoved(
  tx: Tx,
  args: {
    appointmentId: string;
    attendeeUserId: string;
    /** The money line while a refund is only owed; its settlement sends the receipt. */
    refundText?: string;
    /** A conduct removal: the host's reason and the support case, and the case page to open. */
    removal?: { note: string; href: string };
  },
): Promise<StagedNotificationBundle> {
  const appointment = await tx.appointment.findUnique({
    where: { id: args.appointmentId },
    relationLoadStrategy: "join",
    select: {
      appointmentType: true,
      organizationId: true,
      occurrences: {
        where: { deletedAt: null, startsAt: { gt: new Date() } },
        orderBy: { startsAt: "asc" },
        take: 1,
        select: { startsAt: true },
      },
      webinar: { select: { webinarPlan: { select: planSelect } } },
      class: { select: { classPlan: { select: planSelect } } },
    },
  });
  if (!appointment) return {};
  const attendee = await tx.user.findUnique({
    where: { id: args.attendeeUserId },
    select: { name: true },
  });
  const plan =
    appointment.webinar?.webinarPlan ?? appointment.class?.classPlan ?? null;
  const expertName = plan?.expertProfile?.user?.name || "The organiser";
  const startsAt = appointment.occurrences[0]?.startsAt ?? null;
  const dashboardUrl =
    args.removal?.href ??
    notificationHref(appointment.organizationId, "appointments");
  const bells = await notifyAppointmentCancelled(
    [args.attendeeUserId],
    {
      ...notificationScope(appointment.organizationId),
      appointmentId: args.appointmentId,
      appointmentType: appointment.appointmentType,
      expertName,
      learnerName: attendee?.name || "Attendee",
      planTitle: planTitleOrSessionLabel(
        plan?.title,
        appointment.appointmentType,
      ),
      dateTime: startsAt?.toISOString(),
      dashboardUrl,
      cancelledBy: "expert",
      seatRemoved: true,
      ...(args.removal ? { removalNote: args.removal.note } : {}),
    },
    {
      required: { kind: "SEAT_RELEASED", recipients: [args.attendeeUserId] },
      tx,
      entityRef: `appointment:${args.appointmentId}`,
    },
  );
  const rows = await stageAppointmentCancelledEmailOrAbort(tx, {
    appointmentId: args.appointmentId,
    userIds: [args.attendeeUserId],
    attendeeUserIds: [args.attendeeUserId],
    onCalendar: true,
    requiredFor: [args.attendeeUserId],
    ...(args.removal ? { reason: args.removal.note } : {}),
    ...(args.refundText
      ? { refundText: args.refundText, refundUserIds: [args.attendeeUserId] }
      : {}),
    removedFrom: {
      eventLabel: appointment.class ? "class" : "webinar",
      planTitle: planTitleOrSessionLabel(
        plan?.title,
        appointment.appointmentType,
      ),
    },
    startsAt,
    cancelledBy: expertName,
    dashboardUrl,
  });
  return {
    bells: (bells ?? []).map((result) => result?.staged),
    emails: [{ rows, emailType: "APPOINTMENT_CANCELLED" }],
  };
}

const planSelect = {
  title: true,
  expertProfile: { select: { user: { select: { name: true } } } },
} as const;
