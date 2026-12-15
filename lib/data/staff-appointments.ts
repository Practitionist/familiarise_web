/**
 * The staff appointments table, shared by GET /api/staff/appointments and the
 * page's SSR prefetch so both resolve the same JSON-safe payload. Auth stays at
 * the call site.
 */

import { lapsedReleaseWhere } from "@/lib/appointments/lapsed-move-where";
import {
  isDeadOccurrence,
  liveOccurrenceWhere,
} from "@/lib/appointments/occurrences";
import prisma from "@/lib/prisma";
import { runBounded } from "@/lib/db/bounded";
import { AppointmentsType, type Prisma } from "@prisma/client";
import { z } from "zod";
import { toPlain } from "@/lib/data/serialize";
import type { Scope } from "@/lib/api/scope/parse";
import { scopeToWhereOrgId } from "@/lib/api/scope/parse";
import { istDayOf, istDayRange } from "@/lib/backoffice/list-date-range";
import { headlineUserIds } from "@/lib/data/appointment-headline";
import {
  buildStatusWhere,
  CANCELLED_WHERE,
  searchWhere,
} from "@/lib/data/staff-appointment-filters";
import {
  formatStaffAppointment,
  readStaffRows,
  staffRowSelect,
  type ShownSession,
} from "@/lib/data/staff-appointment-row";
import {
  STAFF_APPOINTMENT_TABS,
  type StaffAppointment,
  type StaffAppointmentTab,
  type StaffAppointmentsPayload,
} from "@/lib/data/staff-appointments-schema";

type BookingWhere = Prisma.AppointmentWhereInput;
type SessionWhere = Prisma.AppointmentOccurrenceWhereInput;

export type StaffAppointmentsParams = {
  type?: string | null;
  /** The tab; an unknown one reads as All. */
  tab?: string | null;
  /** The status filter within the tab; an unknown one is no filter. */
  status?: string | null;
  search?: string | null;
  /** India days as `YYYY-MM-DD`, both inclusive, on the session's start. */
  from?: string | null;
  to?: string | null;
  /** The order of When; unset is the tab's own order. */
  sort?: string | null;
  /**
   * Required, not optional: this read covers every tenant, so the caller
   * states `{ kind: "all" }` rather than getting it by leaving a field out.
   */
  scope: Scope;
  page?: number;
  limit?: number;
};

/** Every part that is set, as one condition; undefined when none is. */
function sessionsMatching(
  parts: ReadonlyArray<SessionWhere | undefined>,
): SessionWhere | undefined {
  const set = parts.filter((part): part is SessionWhere => part !== undefined);
  if (set.length <= 1) return set[0];
  return { AND: set };
}

interface TabView {
  /** The bookings the tab lists, within the filters. */
  bookings: BookingWhere;
  /** The sessions the tab reads, and which one each row shows. */
  shown: ShownSession;
  /** The order of When the tab opens in. */
  dir: Prisma.SortOrder;
  /** Every listed booking has a session to show, so none trails the dated rows. */
  datedOnly: boolean;
}

/**
 * Each tab as a DB condition and the sessions it reads. One session predicate
 * filters the rows, picks the session each row shows and orders the list.
 */
function tabView(
  tab: StaffAppointmentTab,
  filters: BookingWhere,
  inRange: SessionWhere | undefined,
  now: Date,
): TabView {
  // Standing: live, or released by a move that lapsed.
  const standing: SessionWhere = {
    OR: [liveOccurrenceWhere, lapsedReleaseWhere(now)],
  };
  const held: SessionWhere = { ...liveOccurrenceWhere, isTentative: false };
  if (tab === "upcoming") {
    const sessions = sessionsMatching([
      inRange,
      standing,
      { endsAt: { gte: now } },
    ]);
    return {
      bookings: {
        AND: [
          filters,
          { occurrences: { some: sessions } },
          buildStatusWhere("scheduled", now) ?? {},
        ],
      },
      shown: { where: sessions, pick: "first" },
      dir: "asc",
      datedOnly: true,
    };
  }
  if (tab === "today") {
    const sessions = sessionsMatching([
      inRange,
      held,
      { startsAt: istDayOf(now) },
    ]);
    return {
      bookings: { AND: [filters, { occurrences: { some: sessions } }] },
      shown: { where: sessions, pick: "first" },
      dir: "asc",
      datedOnly: true,
    };
  }
  if (tab === "past") {
    const sessions = sessionsMatching([inRange, held, { endsAt: { lt: now } }]);
    const ahead: SessionWhere = { AND: [standing, { endsAt: { gte: now } }] };
    return {
      bookings: {
        AND: [
          filters,
          { deletedAt: null },
          { occurrences: { some: sessions } },
          { occurrences: { none: ahead } },
        ],
      },
      shown: { where: sessions, pick: "last" },
      dir: "desc",
      datedOnly: true,
    };
  }
  // A date range lists only bookings with a session inside it.
  const ranged: BookingWhere[] = inRange
    ? [{ occurrences: { some: inRange } }]
    : [];
  return {
    bookings: {
      AND: [
        filters,
        ...ranged,
        ...(tab === "cancelled" ? [CANCELLED_WHERE] : []),
      ],
    },
    shown: { where: inRange, pick: "first" },
    dir: "desc",
    datedOnly: inRange !== undefined,
  };
}

/** The bookings of one page in When order, by the session each tab shows. */
function datedPage(
  view: TabView,
  dir: Prisma.SortOrder,
  skip: number,
  take: number,
) {
  const where: SessionWhere = {
    AND: [view.shown.where ?? {}, { appointment: view.bookings }],
  };
  if (view.shown.pick === "last") {
    return prisma.appointmentOccurrence.groupBy({
      by: ["appointmentId"],
      where,
      _max: { startsAt: true },
      orderBy: [{ _max: { startsAt: dir } }, { appointmentId: "asc" }],
      skip,
      take,
    });
  }
  return prisma.appointmentOccurrence.groupBy({
    by: ["appointmentId"],
    where,
    _min: { startsAt: true },
    orderBy: [{ _min: { startsAt: dir } }, { appointmentId: "asc" }],
    skip,
    take,
  });
}

/**
 * One page of booking ids: bookings with a session to show in When order,
 * then those with no session at all, newest first.
 */
async function pageOfIds(
  view: TabView,
  dir: Prisma.SortOrder,
  offset: number,
  limit: number,
): Promise<string[]> {
  const dated = await datedPage(view, dir, offset, limit);
  const ids = dated.map((group) => group.appointmentId);
  if (view.datedOnly || ids.length === limit) return ids;
  // How many dated rows precede this page's undated ones; counted only when the page holds none.
  const datedTotal =
    ids.length > 0 || offset === 0
      ? offset + ids.length
      : await prisma.appointment.count({
          where: { AND: [view.bookings, { occurrences: { some: {} } }] },
        });
  const undated = await prisma.appointment.findMany({
    where: { AND: [view.bookings, { occurrences: { none: {} } }] },
    orderBy: [{ createdAt: "desc" }, { id: "asc" }],
    skip: Math.max(0, offset - datedTotal),
    take: limit - ids.length,
    select: { id: true },
  });
  return [...ids, ...undated.map((row) => row.id)];
}

/** One batched user read for a page's people, not one per relation path. */
async function usersOf(rows: Parameters<typeof headlineUserIds>[0]) {
  const userIds = headlineUserIds(rows);
  const users =
    userIds.length > 0
      ? await prisma.user.findMany({
          where: { id: { in: userIds } },
          select: { id: true, name: true, email: true, image: true },
        })
      : [];
  return new Map(users.map((u) => [u.id, u]));
}

/**
 * Fetch the staff appointments table as a JSON-safe payload.
 *
 * Single source of truth for both the route and the prefetch: the returned
 * object is the exact shape the client's list query caches, with every date
 * an ISO string.
 */
export async function getStaffAppointments(
  params: StaffAppointmentsParams,
): Promise<StaffAppointmentsPayload> {
  const type = z.nativeEnum(AppointmentsType).safeParse(params.type).data;
  const tab = z
    .enum(STAFF_APPOINTMENT_TABS)
    .catch("all")
    .parse(params.tab ?? "all");
  const page = params.page ?? 1;
  const limit = params.limit ?? 20;
  const offset = (page - 1) * limit;
  const now = new Date();

  const range = istDayRange({
    from: params.from ?? undefined,
    to: params.to ?? undefined,
  });
  const inRange: SessionWhere | undefined = range
    ? { startsAt: range }
    : undefined;
  // `?orgId=` narrows the read to one tenant's bookings.
  const orgWhere = scopeToWhereOrgId(params.scope);
  const statusWhere = buildStatusWhere(params.status ?? null, now);
  const search = params.search?.trim();
  // Status is derived (per-kind lifecycle status), so it is a DB condition here, never a filter over one page.
  const filters: BookingWhere = {
    AND: [
      ...(orgWhere ? [orgWhere] : []),
      ...(type ? [{ appointmentType: type }] : []),
      ...(statusWhere ? [statusWhere] : []),
      ...(search ? [searchWhere(search)] : []),
    ],
  };

  const views = {
    upcoming: tabView("upcoming", filters, inRange, now),
    today: tabView("today", filters, inRange, now),
    past: tabView("past", filters, inRange, now),
    cancelled: tabView("cancelled", filters, inRange, now),
    all: tabView("all", filters, inRange, now),
  } satisfies Record<StaffAppointmentTab, TabView>;
  const view = views[tab];
  const dir =
    params.sort === "asc" || params.sort === "desc" ? params.sort : view.dir;
  const count = (where: BookingWhere) => () =>
    prisma.appointment.count({ where });

  // The page's ids and the tab counts within the filters; the view's `total` is its own tab's count.
  const [ids, upcoming, today, past, cancelled, all] = await runBounded([
    () => pageOfIds(view, dir, offset, limit),
    count(views.upcoming.bookings),
    count(views.today.bookings),
    count(views.past.bookings),
    count(views.cancelled.bookings),
    count(views.all.bookings),
  ] as const);
  const counts = { upcoming, today, past, cancelled, all };
  const total = counts[tab];

  const rows = ids.length > 0 ? await readStaffRows(ids, view.shown) : [];
  const usersById = await usersOf(rows);
  const rowsById = new Map(rows.map((row) => [row.id, row]));
  const appointments: StaffAppointment[] = [];
  for (const id of ids) {
    const row = rowsById.get(id);
    if (row) appointments.push(formatStaffAppointment(row, usersById, now));
  }

  // Payment rows carry the money result extension's inspect symbol, so the
  // payload is made plain before it crosses to a client component.
  return toPlain({
    appointments,
    counts,
    pagination: {
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
      hasMore: offset + limit < total,
    },
  });
}

/** The session a booking's own page leads with: the next one still to end, else the last one held. */
function sessionToShow<
  S extends { endsAt: Date; completionStatus: string; deletedAt: Date | null },
>(sessions: S[], now: Date): S | undefined {
  const standing = sessions.filter((session) => !isDeadOccurrence(session));
  return (
    standing.find((session) => session.endsAt >= now) ??
    standing.at(-1) ??
    sessions.at(-1)
  );
}

/** One booking as a list row, for its own page; null when no booking has the id. */
export async function getStaffAppointment(
  appointmentId: string,
  now: Date = new Date(),
): Promise<StaffAppointment | null> {
  const select = staffRowSelect({ where: undefined, pick: "first" });
  const row = await prisma.appointment.findUnique({
    relationLoadStrategy: "join",
    where: { id: appointmentId },
    select: {
      ...select,
      occurrences: {
        orderBy: { startsAt: "asc" },
        select: select.occurrences.select,
      },
    },
  });
  if (!row) return null;
  const session = sessionToShow(row.occurrences, now);
  const usersById = await usersOf([row]);
  return toPlain(
    formatStaffAppointment(
      { ...row, occurrences: session ? [session] : [] },
      usersById,
      now,
    ),
  );
}
