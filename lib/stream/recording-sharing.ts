import "server-only";

import {
  RecordingStatus,
  RecordingStorageType,
  type Prisma,
} from "@prisma/client";
import { NextResponse } from "next/server";

import { isPrivileged, requireApiAuth } from "@/lib/auth-helpers";
import {
  answerFileRoute,
  fileApiError,
  FileRouteError,
  parseJsonBody,
} from "@/lib/documents/api-error";
import { recordOperatorChange } from "@/lib/backoffice/shared-route-log";
import { liveLearnerSeat } from "@/lib/booking/participants";
import prisma from "@/lib/prisma";
import {
  recordingSourceBodySchema,
  recordingSourceOptionLabel,
  type RecordingSourceKind,
  type RecordingSourceOption,
  type RecordingSourceView,
} from "@/lib/stream/recording-sharing-contract";
import { managedAsNamedExpertWhere } from "@/lib/enterprise/membership-guards";
import { NO_ROW_ID } from "@/schemas/common/id";

/**
 * A class batch's or webinar run's pinned recording source: another run of the
 * same plan that has held a session. Read by the slot rule in
 * `recording-slots.ts`; written only here, under the plan row lock.
 */

interface Actor {
  id: string;
  role: string | null | undefined;
  expertProfileId: string | null | undefined;
}

/** The plan predicate the batch and run update routes use: its managing expert, or ADMIN/STAFF. */
function managedPlan(actor: Actor) {
  return isPrivileged(actor.role)
    ? {}
    : managedAsNamedExpertWhere(actor.expertProfileId ?? NO_ROW_ID);
}

/** A run that has started a session that was not cancelled or moved. */
function heldSessionWhere(now: Date): Prisma.AppointmentWhereInput {
  return {
    deletedAt: null,
    occurrences: {
      some: {
        deletedAt: null,
        startsAt: { lte: now },
        completionStatus: { notIn: ["CANCELLED", "RESCHEDULED"] },
      },
    },
  };
}

const optionSelect = {
  id: true,
  createdAt: true,
  appointment: {
    select: {
      _count: { select: { participants: { where: liveLearnerSeat() } } },
      occurrences: {
        where: { deletedAt: null },
        orderBy: { startsAt: "asc" },
        select: {
          ordinal: true,
          startsAt: true,
          meeting: {
            select: {
              recordings: {
                where: {
                  status: RecordingStatus.AVAILABLE,
                  storageType: RecordingStorageType.PLATFORM,
                },
                select: { id: true },
                take: 1,
              },
            },
          },
        },
      },
    },
  },
} satisfies Prisma.ClassSelect & Prisma.WebinarSelect;

type OptionRow = Prisma.ClassGetPayload<{ select: typeof optionSelect }> & {
  schedulingPeriodStartsAt?: Date | null;
};

/** The picker's start stamp, "3 Oct 2026, 10:00 am", in the zone the slot labels use. */
const startedLabel = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  year: "numeric",
  hour: "numeric",
  minute: "2-digit",
  hour12: true,
  timeZone: "Asia/Kolkata",
});

type RankedOption = RecordingSourceOption & {
  at: number;
  createdAt: number;
  learners: number;
};

function toOption(row: OptionRow, kind: RecordingSourceKind): RankedOption {
  const sessions = row.appointment?.occurrences ?? [];
  const startedAt =
    row.schedulingPeriodStartsAt ?? sessions[0]?.startsAt ?? null;
  const noun = kind === "class" ? "batch" : "run";
  const label = startedAt
    ? `${noun} that started ${startedLabel.format(startedAt)}`
    : `another ${noun}`;
  const recorded = new Set(
    sessions
      .filter((s) => (s.meeting?.recordings.length ?? 0) > 0)
      .map((s) => s.ordinal),
  );
  return {
    id: row.id,
    label: label.charAt(0).toUpperCase() + label.slice(1),
    recordedSessions: recorded.size,
    at: startedAt?.getTime() ?? 0,
    createdAt: row.createdAt.getTime(),
    learners: row.appointment?._count.participants ?? 0,
  };
}

const byCreation = (a: RankedOption, b: RankedOption) =>
  a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

const ORDER_WORDS = ["first", "second", "third", "fourth", "fifth"];

/** The groups of two or more options that would render the same text. */
function collisions(options: RankedOption[]): RankedOption[][] {
  const byText = new Map<string, RankedOption[]>();
  for (const option of options) {
    const text = recordingSourceOptionLabel(option);
    byText.set(text, [...(byText.get(text) ?? []), option]);
  }
  return [...byText.values()].filter((group) => group.length > 1);
}

/** Options whose text collides gain their learner count, then their creation order; the rest stay as they are. */
function discriminate(options: RankedOption[]): void {
  for (const group of collisions(options)) {
    for (const option of group) {
      const n = option.learners;
      option.discriminator =
        n === 0 ? "no learners" : `${n} learner${n === 1 ? "" : "s"}`;
    }
  }
  for (const group of collisions(options)) {
    group.sort(byCreation).forEach((option, i) => {
      option.discriminator = `${option.discriminator} · created ${ORDER_WORDS[i] ?? `#${i + 1}`}`;
    });
  }
}

/** The pin and the plan's other runs a host may pick, or null when the caller does not manage the run. */
export async function loadRecordingSource(
  kind: RecordingSourceKind,
  instanceId: string,
  actor: Actor,
  now: Date,
): Promise<RecordingSourceView | null> {
  const current =
    kind === "class"
      ? await prisma.class.findFirst({
          where: {
            id: instanceId,
            deletedAt: null,
            classPlan: managedPlan(actor),
          },
          select: { classPlanId: true, sharedRecordingsFromId: true },
        })
      : await prisma.webinar.findFirst({
          where: {
            id: instanceId,
            deletedAt: null,
            webinarPlan: managedPlan(actor),
          },
          select: { webinarPlanId: true, sharedRecordingsFromId: true },
        });
  if (!current) return null;
  const sourceId = current.sharedRecordingsFromId;
  // The current pin stays listed even after its run stopped qualifying, so it can be cleared.
  const eligible = [
    { appointment: heldSessionWhere(now) },
    ...(sourceId ? [{ id: sourceId }] : []),
  ];
  const rows: OptionRow[] =
    "classPlanId" in current
      ? await prisma.class.findMany({
          where: {
            classPlanId: current.classPlanId,
            id: { not: instanceId },
            deletedAt: null,
            OR: eligible,
          },
          select: { ...optionSelect, schedulingPeriodStartsAt: true },
        })
      : await prisma.webinar.findMany({
          where: {
            webinarPlanId: current.webinarPlanId,
            id: { not: instanceId },
            deletedAt: null,
            OR: eligible,
          },
          select: optionSelect,
        });
  const ranked = rows.map((row) => toOption(row, kind));
  discriminate(ranked);
  // Newest first; runs that started at the same minute in creation order, then by id.
  const options = ranked
    .sort((a, b) => b.at - a.at || byCreation(a, b))
    .map(
      ({ at: _at, createdAt: _created, learners: _learners, ...option }) =>
        option,
    );
  return { sourceId, options };
}

/** What an operator's audit row says of a pin: the run and the source before and after. */
const sourceChange = (
  targetKind: "Class" | "Webinar",
  targetId: string,
  replaced: { sharedRecordingsFromId: string | null },
  sourceId: string | null,
) => ({
  surface: "appointments.manage" as const,
  action: "recording-source.set",
  targetKind,
  targetId,
  before: { sourceId: replaced.sharedRecordingsFromId },
  after: { sourceId },
});

/**
 * Sets or clears the pin. The source must be another run of the same plan that
 * has held a session; the caller's plan predicate and the source rule ride the
 * update's own `where`, and exactly one row must change.
 */
export async function setRecordingSource(
  kind: RecordingSourceKind,
  instanceId: string,
  sourceId: string | null,
  actor: Actor,
  now: Date,
): Promise<{ sourceId: string | null }> {
  if (sourceId === instanceId) throw new FileRouteError("SHARE_SOURCE_SELF");
  const source = sourceId
    ? {
        some: {
          id: sourceId,
          deletedAt: null,
          appointment: heldSessionWhere(now),
        },
      }
    : undefined;
  return prisma.$transaction(async (tx) => {
    if (kind === "class") {
      const target = await tx.class.findFirst({
        where: {
          id: instanceId,
          deletedAt: null,
          classPlan: managedPlan(actor),
        },
        select: { classPlanId: true, sharedRecordingsFromId: true },
      });
      if (!target) throw new FileRouteError("NOT_FOUND");
      await tx.$executeRaw`SELECT 1 FROM "ClassPlan" WHERE id = ${target.classPlanId} FOR UPDATE`;
      const { count } = await tx.class.updateMany({
        where: {
          id: instanceId,
          deletedAt: null,
          classPlanId: target.classPlanId,
          classPlan: {
            ...managedPlan(actor),
            ...(source && { classes: source }),
          },
        },
        data: { sharedRecordingsFromId: sourceId },
      });
      if (count === 1) {
        await recordOperatorChange(
          tx,
          actor,
          sourceChange("Class", instanceId, target, sourceId),
        );
        return { sourceId };
      }
      const samePlan = sourceId
        ? await tx.class.count({
            where: {
              id: sourceId,
              classPlanId: target.classPlanId,
              deletedAt: null,
            },
          })
        : 0;
      throw refusal(sourceId, samePlan);
    }
    const target = await tx.webinar.findFirst({
      where: {
        id: instanceId,
        deletedAt: null,
        webinarPlan: managedPlan(actor),
      },
      select: { webinarPlanId: true, sharedRecordingsFromId: true },
    });
    if (!target) throw new FileRouteError("NOT_FOUND");
    await tx.$executeRaw`SELECT 1 FROM "WebinarPlan" WHERE id = ${target.webinarPlanId} FOR UPDATE`;
    const { count } = await tx.webinar.updateMany({
      where: {
        id: instanceId,
        deletedAt: null,
        webinarPlanId: target.webinarPlanId,
        webinarPlan: {
          ...managedPlan(actor),
          ...(source && { webinars: source }),
        },
      },
      data: { sharedRecordingsFromId: sourceId },
    });
    if (count === 1) {
      await recordOperatorChange(
        tx,
        actor,
        sourceChange("Webinar", instanceId, target, sourceId),
      );
      return { sourceId };
    }
    const samePlan = sourceId
      ? await tx.webinar.count({
          where: {
            id: sourceId,
            webinarPlanId: target.webinarPlanId,
            deletedAt: null,
          },
        })
      : 0;
    throw refusal(sourceId, samePlan);
  });
}

/** Why the update matched no row: the source's plan or start, else the target went away. */
function refusal(sourceId: string | null, samePlan: number): FileRouteError {
  if (!sourceId) return new FileRouteError("NOT_FOUND");
  return new FileRouteError(
    samePlan > 0 ? "SHARE_SOURCE_NOT_STARTED" : "SHARE_SOURCE_OTHER_PLAN",
  );
}

const instanceIdSchema = recordingSourceBodySchema.shape.sourceId.unwrap();

/** GET: the host's picker data. */
export async function handleGetRecordingSource(
  kind: RecordingSourceKind,
  rawId: string,
): Promise<Response> {
  return answerFileRoute(async () => {
    const auth = await requireApiAuth();
    if (auth.error) return auth.error;
    const id = instanceIdSchema.safeParse(rawId);
    if (!id.success) return fileApiError("NOT_FOUND");
    const view = await loadRecordingSource(
      kind,
      id.data,
      auth.session.user,
      new Date(),
    );
    if (!view) return fileApiError("NOT_FOUND");
    return NextResponse.json(view, {
      headers: { "Cache-Control": "private, no-store" },
    });
  }, "stream");
}

/** PATCH: set or clear the pin. */
export async function handlePatchRecordingSource(
  request: Request,
  kind: RecordingSourceKind,
  rawId: string,
): Promise<Response> {
  return answerFileRoute(async () => {
    const auth = await requireApiAuth();
    if (auth.error) return auth.error;
    const id = instanceIdSchema.safeParse(rawId);
    if (!id.success) return fileApiError("NOT_FOUND");
    const body = await parseJsonBody(request, recordingSourceBodySchema);
    const result = await setRecordingSource(
      kind,
      id.data,
      body.sourceId,
      auth.session.user,
      new Date(),
    );
    return NextResponse.json(result, {
      headers: { "Cache-Control": "private, no-store" },
    });
  }, "stream");
}
