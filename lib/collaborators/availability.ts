import prisma, { type Tx } from "@/lib/prisma";
import { Prisma } from "@prisma/client";
import {
  buildConsultantOccupancyWhere,
  buildDeadHoldFilter,
  buildOccupiedAppointmentFilter,
  OCCUPYING_OCCURRENCE_WHERE,
  timeHoldingParticipant,
} from "@/utils/scheduling-engine/occupancyPolicy";
import {
  findUncoveredAtomIn,
  loadPublishedCoverage,
  windowAtoms,
} from "@/utils/scheduling-engine/availabilityCoverage";
import {
  buildAvailabilityIndex,
  indexCoversAtom,
  type SearchBudget,
} from "@/utils/scheduling-engine/availability-search";
import { SearchTimeoutError } from "@/utils/scheduling-engine/errors";
import { createWeeklyCoverage } from "@/utils/schedule/weekly-projection";
import { intervalStartsOf } from "@/lib/appointments/occurrences";
import { formatForViewer, type ViewerZone } from "@/lib/time/viewer-zone";
import { NO_ROW_ID } from "@/schemas/common/id";

/**
 * AE-2 (#784) — collaborator double-booking guard.
 *
 * A webinar/class co-host commits real time, but co-hosts are NOT slot
 * participants (only the plan owner is denormalized onto AppointmentOccurrence),
 * so neither the `occurrence_no_confirmed_overlap` exclusion constraint nor the
 * owner-scoped availability checks ever see them. Scheduling an event at a time
 * a co-host is already committed elsewhere therefore goes undetected. This guard
 * is called at the event's time-commit so a clash is rejected (→ 409).
 */

export class CollaboratorUnavailableError extends Error {
  constructor(
    public readonly names: string[],
    /** The earliest of the caller's windows a named co-host is busy at, when known. */
    readonly window: CollaboratorWindow | null = null,
    /** The named co-hosts who are busy at `window`; the rest clash with another of the caller's windows. */
    readonly namesThen: string[] = names,
  ) {
    super(`Co-host(s) unavailable at the selected time: ${names.join(", ")}`);
    this.name = "CollaboratorUnavailableError";
  }
}

/**
 * #2010 — host schedule-conflict error when a webinar or class time-commit
 * overlaps an existing confirmed session, live tentative hold, or accepted
 * co-host commitment on the consultant's calendar.
 */
export class ConsultantScheduleConflictError extends Error {
  constructor(
    message = "That time conflicts with another confirmed session on your calendar.",
    /** The caller's own window that met the conflict, when the check knows it; never the commitment it met. */
    readonly window: CollaboratorWindow | null = null,
  ) {
    super(message);
    this.name = "ConsultantScheduleConflictError";
  }
}

/**
 * A co-host's existing commitments: appointments they own (across all 5
 * offering types or direct occurrence ownership), have ACCEPTED a
 * collaboration on, or hold a seat on as someone else's client.
 */
function commitmentClauses(
  consultantProfileId: string,
  consultantUserId: string,
  now: Date,
): Prisma.AppointmentWhereInput[] {
  return [
    { participants: { some: timeHoldingParticipant(now, consultantUserId) } },
    {
      consultation: {
        consultationPlan: { expertProfileId: consultantProfileId },
      },
    },
    {
      mentorship: { mentorshipPlan: { expertProfileId: consultantProfileId } },
    },
    { webinar: { webinarPlan: { expertProfileId: consultantProfileId } } },
    { class: { classPlan: { expertProfileId: consultantProfileId } } },
    { trial: { is: { expertProfileId: consultantProfileId } } },
    {
      webinar: {
        webinarPlan: {
          collaborators: {
            some: { expertProfileId: consultantProfileId, status: "ACCEPTED" },
          },
        },
      },
    },
    {
      class: {
        classPlan: {
          collaborators: {
            some: { expertProfileId: consultantProfileId, status: "ACCEPTED" },
          },
        },
      },
    },
    {
      extraOf: {
        is: {
          class: {
            classPlan: {
              collaborators: {
                some: {
                  expertProfileId: consultantProfileId,
                  status: "ACCEPTED",
                },
              },
            },
          },
        },
      },
    },
    {
      occurrences: {
        some: {
          expertProfileId: consultantProfileId,
          ...OCCUPYING_OCCURRENCE_WHERE,
        },
      },
    },
  ];
}

/** One time range a co-host would have to be free for. */
export interface CollaboratorWindow {
  startsAt: Date;
  endsAt: Date;
}

/**
 * Collapse overlapping/touching windows so the overlap query carries one OR
 * term per distinct busy range rather than one per session. A class allocation
 * hands this dozens of sessions (#784 / #1206); the webinar path hands it one,
 * for which this is the identity.
 */
function mergeWindows(windows: CollaboratorWindow[]): CollaboratorWindow[] {
  const sorted = [...windows].sort(
    (a, b) => a.startsAt.getTime() - b.startsAt.getTime(),
  );
  const merged: CollaboratorWindow[] = [];
  for (const w of sorted) {
    const last = merged[merged.length - 1];
    if (last && w.startsAt.getTime() <= last.endsAt.getTime()) {
      if (w.endsAt.getTime() > last.endsAt.getTime()) last.endsAt = w.endsAt;
      continue;
    }
    merged.push({ startsAt: w.startsAt, endsAt: w.endsAt });
  }
  return merged;
}

/** The earliest of the caller's `windows` that overlaps one of `conflicts`. */
function earliestClash(
  windows: readonly CollaboratorWindow[],
  conflicts: readonly CollaboratorWindow[],
): CollaboratorWindow | null {
  const [clashed] = windows
    .filter((w) =>
      conflicts.some((c) => w.startsAt < c.endsAt && w.endsAt > c.startsAt),
    )
    .sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());
  return clashed
    ? { startsAt: clashed.startsAt, endsAt: clashed.endsAt }
    : null;
}

/** The plan's ACCEPTED co-hosts whose profile still exists. */
function acceptedCohosts(
  db: Pick<Tx, "collaborator">,
  planType: "WEBINAR" | "CLASS",
  planId: string,
) {
  return db.collaborator.findMany({
    where: {
      status: "ACCEPTED",
      expertProfile: { deletedAt: null },
      ...(planType === "WEBINAR"
        ? { webinarPlanId: planId }
        : { classPlanId: planId }),
    },
    select: {
      expertProfileId: true,
      expertProfile: {
        select: { user: { select: { id: true, name: true } } },
      },
    },
  });
}

type HoursDb = Pick<
  Tx,
  "expertProfile" | "availabilityWindowWeekly" | "availabilityWindowCustom"
>;

/** The first of `windows` this expert's published hours do not cover whole, or null; the hours are read once. */
export async function findWindowOutsideHours(
  db: HoursDb,
  expertProfileId: string,
  unordered: readonly CollaboratorWindow[],
): Promise<CollaboratorWindow | null> {
  const windows = [...unordered].sort(
    (a, b) => a.startsAt.getTime() - b.startsAt.getTime(),
  );
  if (windows.length === 0) return null;
  const { weeklyRows, customRows } = await loadPublishedCoverage(
    db,
    expertProfileId,
    windows[0].startsAt,
    new Date(Math.max(...windows.map((w) => w.endsAt.getTime()))),
  );
  const weekly = createWeeklyCoverage(weeklyRows);
  return (
    windows.find((w) =>
      findUncoveredAtomIn(
        windowAtoms(w.startsAt, w.endsAt),
        weekly,
        customRows,
      ),
    ) ?? null
  );
}

/**
 * The first of `windows` an ACCEPTED co-host's published hours do not cover
 * whole, with their name, or null. Each co-host's hours are read once.
 */
export async function findWindowOutsideCohostHours(
  db: HoursDb & Pick<Tx, "collaborator">,
  params: {
    planType: "WEBINAR" | "CLASS";
    planId: string;
    windows: readonly CollaboratorWindow[];
  },
): Promise<{ name: string; window: CollaboratorWindow } | null> {
  if (params.windows.length === 0) return null;
  for (const cohost of await acceptedCohosts(
    db,
    params.planType,
    params.planId,
  )) {
    const window = await findWindowOutsideHours(
      db,
      cohost.expertProfileId,
      params.windows,
    );
    if (window) {
      return { name: cohost.expertProfile.user.name ?? "A co-host", window };
    }
  }
  return null;
}

/** The one sentence for a time outside someone's published hours; `whose` is "Your" or "<name>'s". */
export function publishedHoursSentence(
  whose: string,
  startsAt: Date,
  viewer: ViewerZone,
): string {
  const when = formatForViewer(startsAt, viewer, "EEE d MMM, h:mm a");
  return `${whose} published hours don't cover ${when}. Pick another time.`;
}

/** The one sentence every door gives for a time outside a co-host's hours. */
export const cohostHoursSentence = (
  closed: { name: string; window: CollaboratorWindow },
  viewer: ViewerZone,
): string =>
  publishedHoursSentence(`${closed.name}'s`, closed.window.startsAt, viewer);

type AcceptedCohost = Awaited<ReturnType<typeof acceptedCohosts>>[number];

/** The sessions that make any of `cohosts` busy during any of `windows`, by the one definition the search and the save share. */
function cohostCommitmentWhere(
  cohosts: readonly AcceptedCohost[],
  windows: readonly CollaboratorWindow[],
  excludeAppointmentIds: readonly string[],
  now: Date,
): Prisma.AppointmentOccurrenceWhereInput {
  return {
    // Half-open overlap: existing.start < new.end AND existing.end > new.start.
    OR: windows.map((w) => ({
      startsAt: { lt: w.endsAt },
      endsAt: { gt: w.startsAt },
    })),
    // A pending reschedule's RESCHEDULED hold occupies, as for every reader.
    ...OCCUPYING_OCCURRENCE_WHERE,
    ...(excludeAppointmentIds.length > 0
      ? { appointmentId: { notIn: [...excludeAppointmentIds] } }
      : {}),
    appointment: {
      deletedAt: null,
      OR: buildOccupiedAppointmentFilter(),
      NOT: buildDeadHoldFilter(now),
      // Nested so the commitment clauses keep an OR of their own.
      AND: [
        {
          OR: cohosts.flatMap((c) =>
            commitmentClauses(c.expertProfileId, c.expertProfile.user.id, now),
          ),
        },
      ],
    },
  };
}

/**
 * Every half-hour start (ISO) of `span` that some ACCEPTED co-host has not
 * published or is busy at: one read of the team, one of its commitments, and
 * one of each co-host's hours. Throws `SearchTimeoutError` once `budget` is spent.
 */
export async function loadCohostBlockedStarts(
  db: Tx | typeof prisma,
  params: {
    planType: "WEBINAR" | "CLASS";
    planId: string;
    span: CollaboratorWindow;
    /** The event's own appointments, which never clash with it. */
    excludeAppointmentIds: readonly string[];
    budget: SearchBudget;
  },
): Promise<string[]> {
  const { budget } = params;
  const { startsAt, endsAt } = params.span;
  const cohosts = await acceptedCohosts(db, params.planType, params.planId);
  if (cohosts.length === 0) return [];
  const busy = await db.appointmentOccurrence.findMany({
    where: cohostCommitmentWhere(
      cohosts,
      [params.span],
      params.excludeAppointmentIds,
      new Date(),
    ),
    select: { startsAt: true, endsAt: true },
  });
  const blocked = new Set(
    busy.flatMap((session) =>
      intervalStartsOf(session).map((start) => start.toISOString()),
    ),
  );
  const atoms = windowAtoms(startsAt, endsAt);
  for (const cohost of cohosts) {
    const { weeklyRows, customRows } = await loadPublishedCoverage(
      db,
      cohost.expertProfileId,
      startsAt,
      endsAt,
    );
    const weekly = createWeeklyCoverage(weeklyRows);
    const custom = buildAvailabilityIndex(customRows);
    for (const { start, end } of atoms) {
      if (budget.exhausted()) {
        throw new SearchTimeoutError({
          budgetMs: budget.limitMs,
          spentMs: budget.spentMs(),
          expertProfileId: cohost.expertProfileId,
        });
      }
      const from = start.getTime();
      const to = end.getTime();
      if (!weekly.covers(from, to) && !indexCoversAtom(custom, from, to - from))
        blocked.add(start.toISOString());
    }
  }
  return [...blocked];
}

/**
 * Throws CollaboratorUnavailableError if any ACCEPTED co-host on the plan has a
 * live commitment overlapping ANY of `windows` — confirmed sessions and live
 * holds alike (#1319). No-op when the plan has no accepted collaborators. Run
 * inside the scheduling transaction so the read is consistent with the slot
 * write that follows.
 *
 * The multi-window form exists for CLASS, whose "time commit" is N sessions at
 * once; checking them one call at a time would be N round-trips on the common
 * no-conflict path.
 */
export async function assertCollaboratorsAvailableForWindows(
  db: Tx | typeof prisma,
  params: {
    planType: "WEBINAR" | "CLASS";
    planId: string;
    windows: CollaboratorWindow[];
    /** The event's own appointments, excluded so its slots don't self-conflict. */
    excludeAppointmentIds?: string[];
  },
): Promise<void> {
  const { planType, planId, excludeAppointmentIds } = params;
  const windows = mergeWindows(
    params.windows.filter((w) => w.endsAt.getTime() > w.startsAt.getTime()),
  );
  if (windows.length === 0) return;

  const collaborators = await acceptedCohosts(db, planType, planId);
  if (collaborators.length === 0) return;

  const excluded = (excludeAppointmentIds ?? []).filter(Boolean);

  // #1319 — one instant for every probe below, so the fast path and the
  // per-co-host resolution classify holds against the same clock.
  const now = new Date();

  // Fast path: one query asking whether ANY co-host clashes — no N+1 on the
  // common no-conflict scheduling path.
  const anyClash = await db.appointmentOccurrence.findFirst({
    where: cohostCommitmentWhere(collaborators, windows, excluded, now),
    select: { id: true },
  });
  if (!anyClash) return;

  // A clash exists and will block scheduling; resolve which co-host(s) for the
  // 409 message. This per-co-host probe runs only in that rare blocking case.
  const clashes: { name: string; conflict: CollaboratorWindow }[] = [];
  for (const c of collaborators) {
    const conflict = await db.appointmentOccurrence.findFirst({
      where: cohostCommitmentWhere([c], windows, excluded, now),
      select: { startsAt: true, endsAt: true },
      orderBy: { startsAt: "asc" },
    });
    if (conflict) {
      const name = c.expertProfile.user.name ?? c.expertProfileId;
      clashes.push({ name, conflict });
    }
  }

  if (clashes.length > 0) {
    const window = earliestClash(
      params.windows,
      clashes.map((c) => c.conflict),
    );
    // Each read is that co-host's first conflict, so one busy at the earliest window shows it here.
    const then = clashes.filter(
      (c) => window && earliestClash([window], [c.conflict]),
    );
    throw new CollaboratorUnavailableError(
      clashes.map((c) => c.name),
      window,
      then.map((c) => c.name),
    );
  }
}

/** Single-window form — the webinar (1 session) shape. */
export async function assertCollaboratorsAvailable(
  db: Tx | typeof prisma,
  params: {
    planType: "WEBINAR" | "CLASS";
    planId: string;
    startsAt: Date;
    endsAt: Date;
    /** The event's own appointment, excluded so its slots don't self-conflict. */
    excludeAppointmentId?: string | null;
  },
): Promise<void> {
  return assertCollaboratorsAvailableForWindows(db, {
    planType: params.planType,
    planId: params.planId,
    windows: [{ startsAt: params.startsAt, endsAt: params.endsAt }],
    excludeAppointmentIds: params.excludeAppointmentId
      ? [params.excludeAppointmentId]
      : [],
  });
}

/**
 * #2010 — Throws ConsultantScheduleConflictError if the host consultant has ANY
 * live overlapping commitment across all 5 offering types (Consultation,
 * Subscription, Webinar, Class, Trial), live tentative checkout holds, or
 * accepted co-host commitments on another plan.
 *
 * Complements the PostgreSQL `occurrence_no_confirmed_overlap` GiST exclusion
 * constraint, which only sees non-tentative occurrences whose
 * `consultantProfileId` equals this consultant (missing live tentative holds
 * and co-hosted events where another consultant is the plan owner).
 */
export async function assertConsultantAvailableForWindows(
  db: Tx | typeof prisma,
  params: {
    expertProfileId: string;
    consultantUserId?: string;
    windows: CollaboratorWindow[];
    excludeAppointmentIds?: string[];
  },
): Promise<void> {
  if (!db.appointmentOccurrence?.findFirst) return;

  const windows = mergeWindows(
    params.windows.filter((w) => w.endsAt.getTime() > w.startsAt.getTime()),
  );
  if (windows.length === 0) return;

  const excluded = (params.excludeAppointmentIds ?? []).filter(Boolean);
  const now = new Date();

  const conflict = await db.appointmentOccurrence.findFirst({
    where: {
      OR: windows.map((w) => ({
        startsAt: { lt: w.endsAt },
        endsAt: { gt: w.startsAt },
      })),
      ...OCCUPYING_OCCURRENCE_WHERE,
      ...(excluded.length > 0 ? { appointmentId: { notIn: excluded } } : {}),
      appointment: buildConsultantOccupancyWhere(
        params.expertProfileId,
        params.consultantUserId ?? NO_ROW_ID,
        now,
      ),
    },
    select: { id: true, startsAt: true, endsAt: true },
    orderBy: { startsAt: "asc" },
  });

  if (conflict) {
    throw new ConsultantScheduleConflictError(
      undefined,
      earliestClash(params.windows, [conflict]),
    );
  }
}
