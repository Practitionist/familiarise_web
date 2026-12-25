import type { PlanLevel, Prisma } from "@prisma/client";
import { unstable_cache } from "next/cache";

import { listedProgramWhere } from "@/lib/data/explore-programs";
import { generateProgramImageUrl } from "@/lib/explore/programs";
import prisma from "@/lib/prisma";
import { seatHoldingParticipant } from "@/utils/scheduling-engine/occupancyPolicy";

/** One class batch or webinar that has not started, as the "Starting soon" lists show it. */
export interface UpcomingProgram {
  /** The batch or webinar, not the plan: one plan can run twice. */
  id: string;
  type: "class" | "webinar";
  href: string;
  title: string;
  subtitle: string | null;
  imageUrl: string;
  /** ISO, because the Data Cache stores JSON. */
  startsAt: string;
  pricePaise: number;
  level: PlanLevel;
  language: string;
  /** Sessions in a class; null for a webinar. */
  sessions: number | null;
  /** Hours of a webinar; null for a class. */
  hours: number | null;
  seats: number;
  seatsLeft: number;
  teacher: {
    name: string | null;
    image: string | null;
    headline: string | null;
  } | null;
}

const teacherSelect = {
  select: {
    headline: true,
    user: { select: { name: true, image: true } },
  },
} satisfies Prisma.ExpertProfileDefaultArgs;

const planSelect = {
  id: true,
  title: true,
  subtitle: true,
  imageUrl: true,
  pricePaise: true,
  level: true,
  language: true,
  maxParticipants: true,
  expertProfile: teacherSelect,
} as const;

const liveSession = {
  deletedAt: null,
  isTentative: false,
  completionStatus: { notIn: ["CANCELLED", "RESCHEDULED"] },
} satisfies Prisma.AppointmentOccurrenceWhereInput;

/** Nothing held yet and something ahead: a running class has its own late-joining rules. */
const notStarted = (now: Date) =>
  ({
    deletedAt: null,
    occurrences: {
      some: { ...liveSession, startsAt: { gt: now } },
      none: { ...liveSession, startsAt: { lte: now } },
    },
  }) satisfies Prisma.AppointmentWhereInput;

const appointmentSelect = (now: Date) =>
  ({
    select: {
      occurrences: {
        where: liveSession,
        orderBy: { startsAt: "asc" },
        take: 1,
        select: { startsAt: true },
      },
      _count: {
        select: { participants: { where: seatHoldingParticipant(now) } },
      },
    },
  }) satisfies Prisma.Class$appointmentArgs;

interface UpcomingEvent {
  id: string;
  maxParticipants: number | null;
  appointment: {
    occurrences: { startsAt: Date }[];
    _count: { participants: number };
  } | null;
}

interface UpcomingPlan {
  id: string;
  title: string;
  subtitle: string | null;
  imageUrl: string | null;
  pricePaise: number;
  level: PlanLevel;
  language: string;
  maxParticipants: number;
  expertProfile: {
    headline: string | null;
    user: { name: string | null; image: string | null };
  } | null;
}

function toUpcoming(
  event: UpcomingEvent,
  plan: UpcomingPlan,
  kind: Pick<UpcomingProgram, "type" | "sessions" | "hours">,
): UpcomingProgram[] {
  const startsAt = event.appointment?.occurrences[0]?.startsAt;
  if (!event.appointment || !startsAt) return [];
  const seats = event.maxParticipants ?? plan.maxParticipants;
  const segment = kind.type === "class" ? "classes" : "webinars";
  return [
    {
      ...kind,
      id: event.id,
      href: `/explore/programs/plans/${segment}/${plan.id}`,
      title: plan.title,
      subtitle: plan.subtitle,
      imageUrl: generateProgramImageUrl(plan.imageUrl),
      startsAt: startsAt.toISOString(),
      pricePaise: plan.pricePaise,
      level: plan.level,
      language: plan.language,
      seats,
      seatsLeft: Math.max(0, seats - event.appointment._count.participants),
      teacher: plan.expertProfile && {
        name: plan.expertProfile.user.name,
        image: plan.expertProfile.user.image,
        headline: plan.expertProfile.headline,
      },
    },
  ];
}

/** Enough of each kind to fill any list; the soonest are picked after both are read. */
const READ = 60;
/** Webinars cannot be read in start order, so this is above any number that is scheduled at once. */
const READ_WEBINARS = 300;

/** Listed classes and webinars that have not started, soonest first. */
export async function readUpcomingPrograms(
  now: Date,
): Promise<UpcomingProgram[]> {
  const [classes, webinars] = await Promise.all([
    prisma.class.findMany({
      relationLoadStrategy: "join",
      where: {
        status: "SCHEDULED",
        deletedAt: null,
        classPlan: listedProgramWhere(),
        appointment: notStarted(now),
      },
      orderBy: [{ schedulingPeriodStartsAt: "asc" }, { id: "asc" }],
      take: READ,
      select: {
        id: true,
        maxParticipants: true,
        classPlan: { select: { ...planSelect, totalSessions: true } },
        appointment: appointmentSelect(now),
      },
    }),
    prisma.webinar.findMany({
      relationLoadStrategy: "join",
      where: {
        status: "SCHEDULED",
        deletedAt: null,
        webinarPlan: listedProgramWhere(),
        appointment: notStarted(now),
      },
      orderBy: [{ createdAt: "desc" }, { id: "asc" }],
      take: READ_WEBINARS,
      select: {
        id: true,
        maxParticipants: true,
        webinarPlan: { select: { ...planSelect, durationInHours: true } },
        appointment: appointmentSelect(now),
      },
    }),
  ]);
  return [
    ...classes.flatMap((c) =>
      toUpcoming(c, c.classPlan, {
        type: "class",
        sessions: c.classPlan.totalSessions,
        hours: null,
      }),
    ),
    ...webinars.flatMap((w) =>
      toUpcoming(w, w.webinarPlan, {
        type: "webinar",
        sessions: null,
        hours: w.webinarPlan.durationInHours,
      }),
    ),
  ].sort((a, b) => a.startsAt.localeCompare(b.startsAt));
}

// Seats move with bookings, which purge nothing here, so the window is short.
const cachedUpcoming = unstable_cache(
  () => readUpcomingPrograms(new Date()),
  ["upcoming-programs", "v1"],
  { revalidate: 300, tags: ["programs"] },
);

/** A cached row can start while it is cached, so the past is dropped again on every read. */
export async function getUpcomingPrograms(): Promise<UpcomingProgram[]> {
  const now = new Date().toISOString();
  return (await cachedUpcoming()).filter((p) => p.startsAt > now);
}
