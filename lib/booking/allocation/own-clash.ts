// Names the booking of the expert's own that a refused time clashes with. Only that expert
// reads it, and it never says who the other booking is with.

import type { AppointmentsType } from "@prisma/client";
import { SCHEDULING_INTERVAL_MS } from "@/lib/appointments/occurrences";
import { reportSentryError } from "@/lib/observability/report";
import prisma from "@/lib/prisma";
import { timeRange } from "@/lib/time/time-range";
import {
  formatInViewerZone,
  UTC_ZONE,
  type ViewerZone,
} from "@/lib/time/viewer-zone";
import {
  HostBusyError,
  PickedTimesBookedError,
  type HostClash,
} from "@/utils/scheduling-engine/errors";

const KIND: Record<AppointmentsType, string> = {
  CONSULTATION: "consultation",
  MENTORSHIP: "mentorship",
  WEBINAR: "webinar",
  CLASS: "class",
  TRIAL: "trial",
  EXTRA_SESSION: "extra session",
};

const PLAN = { select: { title: true } };

function readClash({ appointmentId, at, expertProfileId }: HostClash) {
  return prisma.appointmentOccurrence.findFirst({
    relationLoadStrategy: "join",
    where: {
      appointmentId,
      expertProfileId,
      deletedAt: null,
      completionStatus: { not: "CANCELLED" },
      startsAt: { lt: new Date(at.getTime() + SCHEDULING_INTERVAL_MS) },
      endsAt: { gt: at },
    },
    orderBy: { startsAt: "asc" },
    select: {
      startsAt: true,
      endsAt: true,
      appointment: {
        select: {
          appointmentType: true,
          consultation: { select: { consultationPlan: PLAN } },
          mentorship: { select: { mentorshipPlan: PLAN } },
          trial: { select: { mentorshipPlan: PLAN } },
          webinar: { select: { status: true, webinarPlan: PLAN } },
          class: { select: { status: true, classPlan: PLAN } },
        },
      },
    },
  });
}

/** "Sat 2 Jan, 1:30 – 2:30 PM is taken by your draft class “X”."; null leaves the plain refusal. */
export async function ownClashSentence(
  error: unknown,
  reader: { userId?: string | null; zone?: ViewerZone },
): Promise<string | null> {
  const clash =
    error instanceof HostBusyError || error instanceof PickedTimesBookedError
      ? error.hostClash
      : undefined;
  if (!clash || !reader.userId) return null;
  try {
    const own = await prisma.expertProfile.findFirst({
      where: { id: clash.expertProfileId, userId: reader.userId },
      select: { id: true },
    });
    const row = own && (await readClash(clash));
    if (!row) return null;
    const { appointmentType, ...booking } = row.appointment;
    const title = (
      booking.consultation?.consultationPlan ??
      booking.mentorship?.mentorshipPlan ??
      booking.trial?.mentorshipPlan ??
      booking.webinar?.webinarPlan ??
      booking.class?.classPlan
    )?.title;
    const draft = (booking.webinar ?? booking.class)?.status === "DRAFT";
    const { zone, own: savedZone } = reader.zone ?? {
      zone: UTC_ZONE,
      own: false,
    };
    const when = `${formatInViewerZone(row.startsAt, zone, "EEE d MMM")}, ${timeRange(row.startsAt, row.endsAt, zone, { named: !savedZone })}`;
    const named = title ? ` “${title}”` : "";
    const what = `${draft ? "draft " : ""}${KIND[appointmentType]}${named}`;
    return `${when} is taken by your ${what}. Pick another time.`;
  } catch (error_) {
    // The refusal stands without the name.
    reportSentryError(error_, {
      subsystem: "scheduling",
      op: "ownClashSentence",
      expected: true,
      level: "warning",
    });
    return null;
  }
}
