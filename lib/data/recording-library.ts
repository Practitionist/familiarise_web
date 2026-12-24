import "server-only";

import type { Prisma } from "@prisma/client";

import prisma from "@/lib/prisma";
import { orgOwnedAppointmentWhere } from "@/lib/api/scope/list-appointments";
import {
  LIBRARY_PAGE_SIZE,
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
import {
  slotHasMedia,
  timelineOf,
  timelineRows,
  truncateUpcoming,
} from "@/lib/stream/recording-timeline";
import type { LibraryOwner } from "./document-library";

/**
 * The Recordings library read. Each booking is read with the same slot rule
 * as its Recording details page, so a row here always plays there: the
 * viewer's own sessions, parts and catch-up, never another run as a group.
 * The org Everyone view returns counts only.
 */

/** Whether a booking renders is decided in memory over at most this many newest candidates. */
const CANDIDATE_CAP = 200;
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
  const recording = query.q ? { title: contains(query.q) } : {};
  const hasMedia: Prisma.AppointmentWhereInput[] = [
    { occurrences: { some: { meeting: { recordings: { some: recording } } } } },
  ];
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
    hasMedia.push({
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
    { OR: hasMedia },
  ];
  if (query.kind) and.push(withExtraSessions({ appointmentType: query.kind }));
  if (query.person) {
    and.push(withExtraSessions(personWhere(query.person, owner)));
  }
  if (query.from || query.to) {
    const startsAt: Prisma.DateTimeFilter = {};
    if (query.from) startsAt.gte = new Date(`${query.from}T00:00:00Z`);
    if (query.to) {
      const end = new Date(`${query.to}T00:00:00Z`);
      end.setUTCDate(end.getUTCDate() + 1);
      startsAt.lt = end;
    }
    and.push({ occurrences: { some: { deletedAt: null, startsAt } } });
  }
  return { AND: and };
}

const userName = { select: { user: { select: { name: true, id: true } } } };

const soldSelect = {
  mentorship: {
    select: {
      schedulingPeriodStartsAt: true,
      requestedBy: userName,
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
      requestedBy: userName,
      consultationPlan: {
        select: { title: true, expertProfile: userName },
      },
    },
  },
  trial: {
    select: {
      learnerProfile: userName,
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
    take: 1,
    select: { startsAt: true },
  },
} satisfies Prisma.AppointmentSelect;

type SessionRow = Prisma.AppointmentGetPayload<{
  select: typeof sessionSelect;
}>;

function toSession(stored: SessionRow, learnerSide: boolean): LibrarySession {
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
  const learnerName =
    row.consultation?.requestedBy.user.name ??
    row.mentorship?.requestedBy.user.name ??
    row.trial?.learnerProfile.user.name ??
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
    counterpartName: learnerSide ? expertName : learnerName,
  };
}

async function everyoneSummaries(
  appointmentIds: string[],
): Promise<Map<string, { count: number; minutes: number }>> {
  const rows = await prisma.recording.findMany({
    relationLoadStrategy: "join",
    where: {
      status: { notIn: ["FAILED", "EXPIRED"] },
      meeting: { occurrence: { appointmentId: { in: appointmentIds } } },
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

/**
 * Bookings with something recorded, removed or declined, as full timelines;
 * under `q`, a booking whose title misses keeps only the sessions that match.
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
      !needle || view.title.toLowerCase().includes(needle)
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
  // Cards read in schedule order: the booking whose sessions run latest first.
  return groups.sort((a, b) =>
    (b.timeline.lastSessionAt ?? "").localeCompare(
      a.timeline.lastSessionAt ?? "",
    ),
  );
}

function librarySession(
  { view, booking, firstStartsAt }: LoadedRecordingView,
  learnerSide: boolean,
): LibrarySession {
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
    counterpartName: learnerSide ? view.expertName : view.learnerName,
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
  const learnerSide = owner.kind === "personal" && owner.side === "learner";
  const where = sessionsWhere(userId, owner, query);
  const skip = (query.page - 1) * LIBRARY_PAGE_SIZE;

  if (owner.kind === "org" && owner.everyone) {
    const [total, rows] = await Promise.all([
      prisma.appointment.count({ where }),
      prisma.appointment.findMany({
        relationLoadStrategy: "join",
        where,
        select: sessionSelect,
        orderBy: { createdAt: "desc" },
        take: LIBRARY_PAGE_SIZE,
        skip,
      }),
    ]);
    const summaries = await everyoneSummaries(rows.map((row) => row.id));
    return {
      groups: rows.map((row) => ({
        session: { ...toSession(row, false), counterpartName: null },
        files: [],
        summary: {
          recordings: summaries.get(row.id) ?? { count: 0, minutes: 0 },
        },
      })),
      total,
      page: query.page,
      pageSize: LIBRARY_PAGE_SIZE,
    };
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
  const rendered = renderedGroups(ids, views, query.q);
  const page = rendered
    .slice(skip, skip + LIBRARY_PAGE_SIZE)
    .flatMap(({ appointmentId, files, timeline }) => {
      const hit = loaded.get(appointmentId);
      return hit ? [{ loaded: hit, files, timeline }] : [];
    });

  return {
    groups: page.map((g) => ({
      session: librarySession(g.loaded, learnerSide),
      files: g.files,
      timeline: g.timeline,
    })),
    total: rendered.length,
    page: query.page,
    pageSize: LIBRARY_PAGE_SIZE,
  };
}
