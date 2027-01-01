import "server-only";

import type { Prisma } from "@prisma/client";

import prisma from "@/lib/prisma";
import { orgOwnedAppointmentWhere } from "@/lib/api/scope/list-appointments";
import { sessionDayRange } from "@/lib/library/day-range";
import {
  LIBRARY_PAGE_SIZE,
  arrangeLibrary,
  everyoneLibraryQuery,
  type LibraryKind,
  type LibraryPage,
  type LibraryQuery,
  type LibraryRecording,
  type LibrarySession,
  type LibraryTimeline,
} from "@/lib/library/library-query";
import {
  PLAYABLE,
  loadRecordingViews,
  type LoadedRecordingView,
  type RecordingBookingView,
} from "@/lib/stream/recording-slots";
import {
  withExtraSessions,
  withParentPlan,
} from "@/lib/booking/extra-sessions";
import { paidParticipant } from "@/lib/booking/participants";
import { visibleRecordingWhere } from "@/lib/booking/payer-attendance";
import {
  slotHasMedia,
  timelineOf,
  timelineRows,
  truncateUpcoming,
} from "@/lib/stream/recording-timeline";
import type { LibraryOwner } from "./document-library";
import { personNameArms, planTitleArms } from "./library-search";

/**
 * The Recordings library read. Each booking is read with the same slot rule
 * as its Recording details page, so a row here always plays there: the
 * viewer's own sessions, parts and catch-up, never another run as a group.
 * The org Everyone view returns counts only. Sort and `total` cover
 * every booking read, before the page is cut.
 */

/** Whether a booking renders is decided in memory over at most this many newest candidates. */
const CANDIDATE_CAP = 200;
/** The counts-only view reads one light row per booking. */
const EVERYONE_CAP = 500;
const contains = (q: string) => ({ contains: q, mode: "insensitive" as const });

function learnerArms(userId: string): Prisma.AppointmentWhereInput[] {
  return [
    { consultation: { requestedBy: { userId } } },
    { mentorship: { requestedBy: { userId } } },
    { trial: { learnerProfile: { userId } } },
    {
      participants: {
        some: { ...paidParticipant(userId), role: "LEARNER" },
      },
    },
  ];
}

function hostArms(userId: string): Prisma.AppointmentWhereInput[] {
  const owns = { expertProfile: { userId } };
  const cohost = {
    collaborators: {
      some: {
        status: "ACCEPTED" as const,
        tier: "PRESENTER" as const,
        expertProfile: { userId },
      },
    },
  };
  return [
    { consultation: { consultationPlan: owns } },
    { mentorship: { mentorshipPlan: owns } },
    { trial: { expertProfile: { userId } } },
    { webinar: { webinarPlan: { OR: [owns, cohost] } } },
    { class: { classPlan: { OR: [owns, cohost] } } },
  ];
}

function scopeWhere(
  userId: string,
  owner: LibraryOwner,
): Prisma.AppointmentWhereInput {
  if (owner.kind === "personal") {
    return {
      organizationId: null,
      deletedAt: null,
      ...withExtraSessions({
        OR: owner.side === "learner" ? learnerArms(userId) : hostArms(userId),
      }),
    };
  }
  if (owner.everyone) {
    // An extra session carries its class's organisation, so it is one of these bookings itself.
    return { ...orgOwnedAppointmentWhere(owner.orgId), deletedAt: null };
  }
  return {
    organizationId: owner.orgId,
    deletedAt: null,
    ...withExtraSessions({
      OR: [...learnerArms(userId), ...hostArms(userId)],
    }),
  };
}

function personWhere(
  person: string,
  owner: LibraryOwner,
): Prisma.AppointmentWhereInput {
  if (owner.kind === "personal" && owner.side === "learner") {
    return { OR: hostArms(person) };
  }
  if (owner.kind === "personal") return { OR: learnerArms(person) };
  return { OR: [...learnerArms(person), ...hostArms(person)] };
}

function sessionsWhere(
  userId: string,
  owner: LibraryOwner,
  query: LibraryQuery,
): Prisma.AppointmentWhereInput {
  const learnerView = owner.kind === "personal" && owner.side === "learner";
  const hasMedia: Prisma.AppointmentWhereInput[] = [
    { occurrences: { some: { meeting: { recordings: { some: {} } } } } },
  ];
  const catchUp: Prisma.AppointmentWhereInput[] = [];
  // A learner's ended run may catch up when its plan shares and some run has something playable.
  if (learnerView || (owner.kind === "org" && !owner.everyone)) {
    const now = new Date();
    const playableRun = {
      appointment: {
        deletedAt: null,
        occurrences: {
          some: {
            deletedAt: null,
            endsAt: { lt: now },
            completionStatus: {
              notIn: ["CANCELLED" as const, "RESCHEDULED" as const],
            },
            meeting: {
              recordings: { some: { status: { in: [...PLAYABLE] } } },
            },
          },
        },
      },
    };
    catchUp.push({
      occurrences: { some: { deletedAt: null, endsAt: { lt: now } } },
      OR: [
        { class: { classPlan: { classes: { some: playableRun } } } },
        {
          webinar: {
            webinarPlan: {
              shareRecordingsWithAllAttendees: true,
              webinars: { some: playableRun },
            },
          },
        },
      ],
    });
  }
  const and: Prisma.AppointmentWhereInput[] = [
    scopeWhere(userId, owner),
    { OR: [...hasMedia, ...catchUp] },
  ];
  if (query.q) {
    const sides =
      owner.kind === "personal"
        ? [owner.side === "learner" ? "expert" : "learner"]
        : ["expert", "learner"];
    and.push({
      OR: [
        withExtraSessions({
          OR: [
            ...planTitleArms(query.q),
            ...sides.flatMap((side) =>
              personNameArms(query.q, side as "expert" | "learner"),
            ),
          ],
        }),
        {
          occurrences: {
            some: {
              meeting: {
                recordings: { some: { title: contains(query.q) } },
              },
            },
          },
        },
        // A catch-up's files sit on another run; the rows are matched in memory.
        ...catchUp,
      ],
    });
  }
  if (query.kind) and.push(withExtraSessions({ appointmentType: query.kind }));
  if (query.person) {
    and.push(withExtraSessions(personWhere(query.person, owner)));
  }
  const startsAt = sessionDayRange(query);
  if (startsAt) {
    and.push({ occurrences: { some: { deletedAt: null, startsAt } } });
  }
  return { AND: and };
}

const userName = { select: { user: { select: { name: true, id: true } } } };

const soldSelect = {
  mentorship: {
    select: {
      schedulingPeriodStartsAt: true,
      mentorshipPlan: {
        select: { title: true, expertProfile: userName },
      },
    },
  },
  class: {
    select: {
      classPlan: { select: { title: true, expertProfile: userName } },
    },
  },
} satisfies Prisma.AppointmentSelect;

const sessionSelect = {
  id: true,
  appointmentType: true,
  createdAt: true,
  consultation: {
    select: {
      consultationPlan: {
        select: { title: true, expertProfile: userName },
      },
    },
  },
  trial: {
    select: {
      expertProfile: userName,
      mentorshipPlan: { select: { title: true } },
    },
  },
  webinar: {
    select: {
      webinarPlan: { select: { title: true, expertProfile: userName } },
    },
  },
  ...soldSelect,
  extraOf: { select: soldSelect },
  occurrences: {
    where: { deletedAt: null },
    orderBy: { startsAt: "asc" as const },
    select: { startsAt: true },
  },
} satisfies Prisma.AppointmentSelect;

type SessionRow = Prisma.AppointmentGetPayload<{
  select: typeof sessionSelect;
}>;

function toSession(stored: SessionRow): LibrarySession {
  const row = withParentPlan(stored);
  const plan =
    row.consultation?.consultationPlan ??
    row.mentorship?.mentorshipPlan ??
    row.webinar?.webinarPlan ??
    row.class?.classPlan ??
    null;
  const title = plan?.title ?? row.trial?.mentorshipPlan.title ?? "Session";
  const expertName =
    plan?.expertProfile?.user.name ??
    row.trial?.expertProfile.user.name ??
    null;
  return {
    appointmentId: row.id,
    kind: (row.extraOf
      ? row.class
        ? "CLASS"
        : "MENTORSHIP"
      : row.appointmentType) as LibraryKind,
    title,
    startsAt:
      (
        row.occurrences[0]?.startsAt ?? row.mentorship?.schedulingPeriodStartsAt
      )?.toISOString() ?? null,
    sessionCount: null,
    expertName,
    counterpartName: null,
  };
}

async function everyoneSummaries(
  appointmentIds: string[],
  visible: Prisma.AppointmentOccurrenceWhereInput,
): Promise<Map<string, { count: number; minutes: number }>> {
  const rows = await prisma.recording.findMany({
    relationLoadStrategy: "join",
    where: {
      status: { notIn: ["FAILED", "EXPIRED"] },
      meeting: {
        occurrence: {
          AND: [{ appointmentId: { in: appointmentIds } }, visible],
        },
      },
    },
    select: {
      durationInMinutes: true,
      meeting: { select: { occurrence: { select: { appointmentId: true } } } },
    },
  });
  const summaries = new Map<string, { count: number; minutes: number }>();
  for (const row of rows) {
    const id = row.meeting.occurrence.appointmentId;
    const sum = summaries.get(id) ?? { count: 0, minutes: 0 };
    sum.count += 1;
    sum.minutes += row.durationInMinutes;
    summaries.set(id, sum);
  }
  return summaries;
}

/** The other person on the booking from the viewer's side; null for a hosted group. */
function counterpartOf(view: RecordingBookingView): string | null {
  return view.viewerRole === "host" ? view.learnerName : view.expertName;
}

/**
 * Bookings with something recorded, removed or declined, as full timelines;
 * under `q`, a booking whose title and person miss keeps only the sessions that match.
 */
export function renderedGroups(
  candidateIds: string[],
  views: Map<string, RecordingBookingView>,
  q: string,
): {
  appointmentId: string;
  files: LibraryRecording[];
  timeline: LibraryTimeline;
}[] {
  const needle = q.toLowerCase();
  const groups = candidateIds.flatMap((appointmentId) => {
    const view = views.get(appointmentId);
    if (!view?.slots.some(slotHasMedia)) return [];
    const all = timelineRows(view);
    const header = timelineOf(view, all);
    const matching =
      !needle ||
      view.title.toLowerCase().includes(needle) ||
      counterpartOf(view)?.toLowerCase().includes(needle)
        ? all
        : all.filter(
            (f) =>
              f.title.toLowerCase().includes(needle) ||
              f.parts.some((p) => p.title.toLowerCase().includes(needle)),
          );
    if (!matching.some((f) => f.state !== "upcoming")) return [];
    const { rows, moreUpcoming } = truncateUpcoming(matching);
    return [
      { appointmentId, files: rows, timeline: { ...header, moreUpcoming } },
    ];
  });
  return groups;
}

function librarySession({
  view,
  booking,
  firstStartsAt,
}: LoadedRecordingView): LibrarySession {
  return {
    appointmentId: booking.id,
    bookingId: view.pageAppointmentId,
    kind: view.kind as LibraryKind,
    title: view.title,
    startsAt:
      (
        firstStartsAt ?? booking.mentorship?.schedulingPeriodStartsAt
      )?.toISOString() ?? null,
    sessionCount: view.slots.length,
    expertName: view.expertName,
    counterpartName: counterpartOf(view),
  };
}

/** Names a hosted webinar's or class's audience by its size; a group has no one person. */
async function withAudiences(
  sessions: LibrarySession[],
): Promise<LibrarySession[]> {
  const groupIds = sessions
    .filter((s) => s.counterpartName === null)
    .map((s) => s.bookingId ?? s.appointmentId);
  if (groupIds.length === 0) return sessions;
  const seats = await prisma.appointmentParticipant.groupBy({
    by: ["appointmentId"],
    where: {
      appointmentId: { in: groupIds },
      role: "LEARNER",
      ...paidParticipant(),
    },
    _count: { _all: true },
  });
  const sizes = new Map(seats.map((r) => [r.appointmentId, r._count._all]));
  return sessions.map((session) => {
    const size = sizes.get(session.bookingId ?? session.appointmentId);
    return session.counterpartName === null && size
      ? {
          ...session,
          counterpartName: `${size} learner${size === 1 ? "" : "s"}`,
        }
      : session;
  });
}

/** The counts-only view: one light read, ordered in memory by each booking's latest session. */
async function readEveryoneRecordings(
  orgId: string,
  where: Prisma.AppointmentWhereInput,
  query: LibraryQuery,
): Promise<LibraryPage<LibraryRecording>> {
  // A recording tells that its session was held, so a payer's waits for the verdict.
  const visible = await visibleRecordingWhere(
    prisma,
    orgId,
    orgOwnedAppointmentWhere(orgId),
    new Date(),
  );
  const rows = await prisma.appointment.findMany({
    relationLoadStrategy: "join",
    where: {
      ...where,
      occurrences: {
        some: { AND: [visible, { meeting: { recordings: { some: {} } } }] },
      },
    },
    select: sessionSelect,
    orderBy: { createdAt: "desc" },
    take: EVERYONE_CAP,
  });
  const sessions = arrangeLibrary(
    rows.map((row) => ({
      session: { ...toSession(row), counterpartName: null },
      lastStartsAt: row.occurrences.at(-1)?.startsAt.toISOString() ?? null,
    })),
    (r) => ({
      activity: r.lastStartsAt ?? r.session.startsAt,
      person: null,
    }),
    query,
  );
  const skip = (query.page - 1) * LIBRARY_PAGE_SIZE;
  const page = sessions.slice(skip, skip + LIBRARY_PAGE_SIZE);
  const summaries = await everyoneSummaries(
    page.map((r) => r.session.appointmentId),
    visible,
  );
  return {
    groups: page.map(({ session }) => ({
      session,
      files: [],
      summary: {
        recordings: summaries.get(session.appointmentId) ?? {
          count: 0,
          minutes: 0,
        },
      },
    })),
    total: sessions.length,
    ...(rows.length === EVERYONE_CAP ? { cappedAt: EVERYONE_CAP } : {}),
    page: query.page,
    pageSize: LIBRARY_PAGE_SIZE,
  };
}

export async function readRecordingLibrary(args: {
  userId: string;
  owner: LibraryOwner;
  query: LibraryQuery;
}): Promise<LibraryPage<LibraryRecording>> {
  const { userId, owner } = args;
  const query =
    owner.kind === "org" && owner.everyone
      ? everyoneLibraryQuery(args.query)
      : args.query;
  const where = sessionsWhere(userId, owner, query);
  if (owner.kind === "org" && owner.everyone) {
    return readEveryoneRecordings(owner.orgId, where, query);
  }

  const candidates = await prisma.appointment.findMany({
    where,
    select: { id: true, appointmentType: true },
    orderBy: { createdAt: "desc" },
    take: CANDIDATE_CAP,
  });
  const ids = candidates.map((c) => c.id);
  const loaded = await loadRecordingViews(
    ids,
    userId,
    new Date(),
    new Set(candidates.map((c) => c.appointmentType)),
  );
  const views = new Map([...loaded].map(([id, l]) => [id, l.view]));
  const rendered = arrangeLibrary(
    renderedGroups(ids, views, query.q).flatMap((group) => {
      const hit = loaded.get(group.appointmentId);
      return hit ? [{ ...group, loaded: hit }] : [];
    }),
    (g) => ({
      activity: g.timeline.lastSessionAt,
      person: counterpartOf(g.loaded.view),
    }),
    query,
  );
  const skip = (query.page - 1) * LIBRARY_PAGE_SIZE;
  const page = rendered.slice(skip, skip + LIBRARY_PAGE_SIZE);
  const sessions = await withAudiences(
    page.map((g) => librarySession(g.loaded)),
  );

  return {
    groups: page.map((g, i) => ({
      session: sessions[i]!,
      files: g.files,
      timeline: g.timeline,
    })),
    total: rendered.length,
    ...(candidates.length === CANDIDATE_CAP ? { cappedAt: CANDIDATE_CAP } : {}),
    page: query.page,
    pageSize: LIBRARY_PAGE_SIZE,
  };
}
