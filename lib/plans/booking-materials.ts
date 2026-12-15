import "server-only";

import type { OccurrenceCompletionStatus, Prisma } from "@prisma/client";

import prisma from "@/lib/prisma";
import { hostMaterialWhere, materialReaderWhere } from "./material-access";
import {
  WEBINAR_SESSION_COUNT,
  curriculumTitle,
  sessionLabel,
  sessionNoLongerScheduled,
} from "./material-scope";

export interface BookingMaterial {
  id: string;
  name: string;
  mimeType: string;
  fileSize: number;
  description: string | null;
  /** The stored object is gone; the file cannot be opened until it is replaced. */
  isStorageMissing: boolean;
}

interface BookingSessionMaterial extends BookingMaterial {
  /** Scoped to this booking's batch only, not every batch of the plan. */
  batchOnly: boolean;
}

interface BookingSessionMaterials {
  ordinal: number;
  /** "Session 2 · Pricing basics", or "Session 2". */
  label: string;
  /** This booking's session at that ordinal, when it has one. */
  occurrenceId: string | null;
  /** False when the plan no longer has this many sessions; only hosts receive such a group. */
  scheduled: boolean;
  materials: BookingSessionMaterial[];
}

export interface BookingMaterials {
  /** Whole-offering files. */
  materials: BookingMaterial[];
  /** Session files of this booking's batch, by ordinal. */
  sessions: BookingSessionMaterials[];
}

const rowSelect = {
  id: true,
  originalName: true,
  mimeType: true,
  fileSize: true,
  description: true,
  isStorageMissing: true,
  sessionOrdinal: true,
  classId: true,
  webinarId: true,
} as const satisfies Prisma.PlanMaterialSelect;

type Row = Prisma.PlanMaterialGetPayload<{ select: typeof rowSelect }>;

function toMaterial(m: Row): BookingMaterial {
  return {
    id: m.id,
    name: m.originalName,
    mimeType: m.mimeType,
    fileSize: m.fileSize,
    description: m.description,
    isStorageMissing: m.isStorageMissing,
  };
}

const ENDED_UNHELD = new Set<OccurrenceCompletionStatus>([
  "CANCELLED",
  "RESCHEDULED",
  "VOIDED",
]);

/**
 * The session the learner attends at an ordinal: its one live row (a make-up
 * shares the ordinal of the session it replaces), else the earliest row there.
 */
function attendedOccurrenceId(
  occurrences: readonly {
    id: string;
    ordinal: number;
    completionStatus: OccurrenceCompletionStatus;
    hostCancelledAt: Date | null;
  }[],
  ordinal: number,
): string | null {
  const atOrdinal = occurrences.filter((o) => o.ordinal === ordinal);
  const live = atOrdinal.find(
    (o) => !ENDED_UNHELD.has(o.completionStatus) && o.hostCancelledAt === null,
  );
  return (live ?? atOrdinal[0])?.id ?? null;
}

/**
 * The plan materials of one booking that this viewer may open (host or paid
 * learner), in display order: whole-offering files, then each session's files
 * for every batch and for this booking's batch. Another batch's files never
 * appear; a session past the plan's session count is returned to hosts only.
 */
export async function readBookingMaterials(
  appointmentId: string,
  userId: string,
): Promise<BookingMaterials | null> {
  const appointment = await prisma.appointment.findFirst({
    relationLoadStrategy: "join",
    where: { id: appointmentId, deletedAt: null },
    select: {
      consultation: { select: { consultationPlanId: true } },
      mentorship: { select: { mentorshipPlanId: true } },
      trial: { select: { mentorshipPlanId: true } },
      webinar: { select: { id: true, webinarPlanId: true } },
      class: {
        select: {
          id: true,
          classPlanId: true,
          classPlan: {
            select: {
              totalSessions: true,
              classContents: { select: { order: true, title: true } },
            },
          },
        },
      },
      occurrences: {
        where: { deletedAt: null },
        orderBy: [{ ordinal: "asc" }, { createdAt: "asc" }, { id: "asc" }],
        select: {
          id: true,
          ordinal: true,
          completionStatus: true,
          hostCancelledAt: true,
        },
      },
    },
  });
  if (!appointment) return null;
  const plan: Prisma.PlanMaterialWhereInput | null = appointment.consultation
    ? { consultationPlanId: appointment.consultation.consultationPlanId }
    : appointment.mentorship
      ? { mentorshipPlanId: appointment.mentorship.mentorshipPlanId }
      : appointment.trial
        ? { mentorshipPlanId: appointment.trial.mentorshipPlanId }
        : appointment.webinar
          ? {
              webinarPlanId: appointment.webinar.webinarPlanId,
              OR: [{ webinarId: null }, { webinarId: appointment.webinar.id }],
            }
          : appointment.class
            ? {
                classPlanId: appointment.class.classPlanId,
                OR: [{ classId: null }, { classId: appointment.class.id }],
              }
            : null;
  if (!plan) return { materials: [], sessions: [] };
  const rows = await prisma.planMaterial.findMany({
    where: { AND: [plan, materialReaderWhere(userId)] },
    orderBy: [{ order: "asc" }, { uploadedAt: "asc" }],
    select: rowSelect,
  });

  const sessionCount = appointment.class
    ? appointment.class.classPlan.totalSessions
    : appointment.webinar
      ? WEBINAR_SESSION_COUNT
      : 0;
  const contents = appointment.class?.classPlan.classContents ?? [];
  const sessionRows = rows.filter((m) => m.sessionOrdinal !== null);
  // Hosts see host-arm rows for every row of the plan, so one lookup decides it.
  const unscheduled = sessionRows.some((m) =>
    sessionNoLongerScheduled(m.sessionOrdinal, sessionCount),
  );
  const viewerIsHost =
    unscheduled &&
    (await prisma.planMaterial.count({
      where: { AND: [plan, hostMaterialWhere(userId)] },
    })) > 0;

  const groups = new Map<number, BookingSessionMaterials>();
  for (const m of sessionRows) {
    const ordinal = m.sessionOrdinal ?? 0;
    const scheduled = !sessionNoLongerScheduled(ordinal, sessionCount);
    if (!scheduled && !viewerIsHost) continue;
    let group = groups.get(ordinal);
    if (!group) {
      group = {
        ordinal,
        label: sessionLabel(ordinal, curriculumTitle(ordinal, contents)),
        occurrenceId: attendedOccurrenceId(appointment.occurrences, ordinal),
        scheduled,
        materials: [],
      };
      groups.set(ordinal, group);
    }
    group.materials.push({
      ...toMaterial(m),
      batchOnly: m.classId !== null || m.webinarId !== null,
    });
  }
  const sessions = [...groups.values()].sort((a, b) => a.ordinal - b.ordinal);
  // Every-batch files first, then this batch's, each in its own scope's order.
  for (const group of sessions) {
    group.materials.sort((a, b) => Number(a.batchOnly) - Number(b.batchOnly));
  }
  return {
    materials: rows.filter((m) => m.sessionOrdinal === null).map(toMaterial),
    sessions,
  };
}
